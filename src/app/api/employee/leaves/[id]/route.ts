import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/auth';
import dbConnect from '@/lib/mongodb';
import Leave from '@/models/Leave';
import User from '@/models/User';
import {
  formatMedicalCertificateFilename,
  getFileExtension,
  isValidMedicalCertificateType,
  uploadFileToWorkDrive,
} from '@/lib/zohoWorkdrive';

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { id } = await params;
    await dbConnect();

    const leave = await Leave.findById(id, null, { bypassTenant: true });
    if (!leave) {
      return NextResponse.json({ error: 'Leave request not found' }, { status: 404 });
    }

    if (leave.userId.toString() !== session.user.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
    }

    if (leave.status !== 'pending') {
      return NextResponse.json({ error: 'Only pending leave requests can be edited.' }, { status: 400 });
    }

    const user = await User.findById(session.user.id, null, { bypassTenant: true });
    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    let leaveType = '';
    let fromDate = '';
    let toDate = '';
    let reason = '';
    let duration = 'full_day';
    let halfDaySession: string | null = null;
    let existingAttachments: string[] = [];
    const filesToUpload: { buffer: Buffer; originalName: string; mimeType: string }[] = [];

    const contentType = req.headers.get('content-type') || '';

    if (contentType.includes('multipart/form-data')) {
      const formData = await req.formData();
      leaveType = (formData.get('leaveType') as string) || '';
      fromDate = (formData.get('fromDate') as string) || '';
      toDate = (formData.get('toDate') as string) || '';
      reason = (formData.get('reason') as string) || '';
      duration = (formData.get('duration') as string) || 'full_day';
      const rawHalfDay = (formData.get('halfDaySession') as string) || '';
      halfDaySession = rawHalfDay === '' ? null : rawHalfDay;

      const existingRaw = formData.get('existingAttachments') as string;
      if (existingRaw) {
        try {
          const parsed = JSON.parse(existingRaw);
          if (Array.isArray(parsed)) {
            existingAttachments = parsed.filter((item) => typeof item === 'string');
          }
        } catch {
          existingAttachments = [];
        }
      }

      const fileEntries = formData.getAll('files');
      for (const entry of fileEntries) {
        if (entry instanceof File && entry.size > 0) {
          const buffer = Buffer.from(await entry.arrayBuffer());
          filesToUpload.push({
            buffer,
            originalName: entry.name,
            mimeType: entry.type || 'application/pdf',
          });
        }
      }
    } else {
      const body = await req.json();
      leaveType = body.leaveType || '';
      fromDate = body.fromDate || '';
      toDate = body.toDate || '';
      reason = body.reason || '';
      duration = body.duration || 'full_day';
      halfDaySession = (body.halfDaySession === '' || !body.halfDaySession) ? null : body.halfDaySession;
      existingAttachments = Array.isArray(body.existingAttachments)
        ? body.existingAttachments.filter((item: any) => typeof item === 'string')
        : [];
    }

    const finalHalfDaySession = (halfDaySession === '' || !halfDaySession) ? null : halfDaySession;

    if (!leaveType || !fromDate || !toDate || !reason) {
      return NextResponse.json({ error: 'Missing required leave fields' }, { status: 400 });
    }

    const start = new Date(fromDate);
    const end = new Date(toDate);
    let numberOfDays = Math.ceil((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)) + 1;

    if (numberOfDays <= 0) {
      return NextResponse.json({ error: 'Invalid date range' }, { status: 400 });
    }

    if (duration === 'half_day') {
      if (numberOfDays !== 1) {
        return NextResponse.json({ error: 'Half day leave must be for a single date' }, { status: 400 });
      }
      if (!finalHalfDaySession) {
        return NextResponse.json({ error: 'Session (First Half / Second Half) is required for half day leave' }, { status: 400 });
      }
      numberOfDays = 0.5;
    }

    if (duration === 'half_day') {
      const LeavePolicy = (await import('@/models/LeavePolicy')).default;
      const policy = await LeavePolicy.findOne({
        $or: [
          { leaveType: leaveType, companyId: user.companyId },
          { name: leaveType, companyId: user.companyId },
          { leaveType: leaveType },
          { name: leaveType }
        ]
      });

      if (policy && policy.allowHalfDay === false) {
        return NextResponse.json({ error: `Half-day leaves are not permitted for ${leaveType}.` }, { status: 400 });
      }
    }

    const Holiday = (await import('@/models/Holiday')).default;
    const isHoliday = await Holiday.exists({
      date: { $gte: start, $lte: end },
      holidayType: { $in: ['public', 'company'] }
    });
    if (isHoliday) {
      return NextResponse.json({ error: 'Cannot apply for leave on a Public or Company Holiday.' }, { status: 400 });
    }

    const overlappingLeaves = await Leave.find({
      _id: { $ne: id },
      userId: session.user.id,
      status: { $in: ['pending', 'approved'] },
      fromDate: { $lte: end },
      toDate: { $gte: start }
    }, null, { bypassTenant: true });

    if (overlappingLeaves.length > 0) {
      if (duration === 'half_day') {
        for (const ol of overlappingLeaves) {
          if (ol.duration !== 'half_day') {
            return NextResponse.json({ error: 'You already have a full day leave during this period.' }, { status: 400 });
          }
          if (ol.halfDaySession === finalHalfDaySession) {
            return NextResponse.json({
              error: `You already have a leave request for the ${finalHalfDaySession === 'first_half' ? 'First Half' : 'Second Half'} on this date.`
            }, { status: 400 });
          }
        }
      } else {
        return NextResponse.json({ error: 'You already have a pending or approved leave during this period.' }, { status: 400 });
      }
    }

    const { LeaveBalanceEngine } = await import('@/services/LeaveBalanceEngine');
    const eligibility = await LeaveBalanceEngine.checkEligibility(session.user.id, leaveType, numberOfDays, true, id);

    if (!eligibility.eligible) {
      return NextResponse.json({ error: eligibility.reason }, { status: 400 });
    }

    if (leaveType === 'Restricted Holiday' || leaveType === 'Restricted Leave') {
      const days = [];
      let currentDate = new Date(start);
      while (currentDate <= end) {
        days.push(new Date(currentDate));
        currentDate.setDate(currentDate.getDate() + 1);
      }

      for (const day of days) {
        const utcStart = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 0, 0, 0, 0));
        const utcEnd = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 23, 59, 59, 999));

        const isRH = await Holiday.exists({
          date: {
            $gte: new Date(utcStart.getTime() - 14 * 3600 * 1000),
            $lte: new Date(utcEnd.getTime() + 14 * 3600 * 1000)
          },
          holidayType: 'restricted'
        });
        if (!isRH) {
          const dateStr = day.toISOString().split('T')[0];
          return NextResponse.json({ error: `You can only apply for Restricted Holiday on designated restricted holidays. ${dateStr} is not a Restricted Holiday.` }, { status: 400 });
        }
      }
    }

    const finalAttachments: string[] = leaveType === 'Sick Leave' ? [...existingAttachments] : [];

    if (leaveType === 'Sick Leave' && filesToUpload.length > 0) {
      for (let i = 0; i < filesToUpload.length; i++) {
        const fileItem = filesToUpload[i];

        if (!isValidMedicalCertificateType(fileItem.originalName, fileItem.mimeType)) {
          return NextResponse.json(
            { error: `Invalid file format for "${fileItem.originalName}". Only PDF, PNG, JPG, and JPEG files are allowed.` },
            { status: 400 }
          );
        }

        const ext = getFileExtension(fileItem.originalName, fileItem.mimeType);
        const renamedFilename = formatMedicalCertificateFilename({
          employeeName: user.name,
          leaveDate: fromDate,
          extension: ext,
          index: existingAttachments.length + i,
        });

        try {
          const uploadResult = await uploadFileToWorkDrive({
            content: fileItem.buffer,
            filename: renamedFilename,
            contentType: fileItem.mimeType,
          });
          finalAttachments.push(uploadResult.directUrl);
        } catch (uploadError: any) {
          console.error('WorkDrive upload error:', uploadError.response?.data || uploadError.message);
          return NextResponse.json(
            { error: `Failed to upload medical certificate to Zoho WorkDrive: ${uploadError.message}` },
            { status: 500 }
          );
        }
      }
    }

    if (eligibility.requiresDocument && finalAttachments.length === 0) {
      return NextResponse.json({ error: 'Supporting documents are required for this leave type.' }, { status: 400 });
    }

    leave.leaveType = leaveType;
    leave.fromDate = start;
    leave.toDate = end;
    leave.numberOfDays = numberOfDays;
    leave.duration = duration as any;
    leave.halfDaySession = finalHalfDaySession as any;
    leave.reason = reason;
    leave.attachments = finalAttachments;

    await leave.save({ bypassTenant: true } as any);

    return NextResponse.json({ message: 'Leave updated successfully', leave });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { id } = await params;
    await dbConnect();

    const leave = await Leave.findById(id, null, { bypassTenant: true });
    if (!leave) {
      return NextResponse.json({ error: 'Leave request not found' }, { status: 404 });
    }

    if (leave.userId.toString() !== session.user.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
    }

    if (leave.status !== 'pending') {
      return NextResponse.json({ error: 'Only pending leave requests can be deleted.' }, { status: 400 });
    }

    await Leave.deleteOne({ _id: id }, { bypassTenant: true });

    return NextResponse.json({ message: 'Leave deleted successfully' });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

