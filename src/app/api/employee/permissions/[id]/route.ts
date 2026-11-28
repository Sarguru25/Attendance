import { NextRequest } from 'next/server';
import { auth } from '@/auth';
import dbConnect from '@/lib/mongodb';
import Permission from '@/models/Permission';

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { id } = await params;
    const body = await req.json();
    const { date, fromTime, toTime, duration, reason } = body;

    if (!date || !fromTime || !toTime || !duration || !reason) {
      return Response.json({ error: 'Missing required fields' }, { status: 400 });
    }

    if (duration <= 0) {
      return Response.json({ error: 'Duration must be greater than 0' }, { status: 400 });
    }

    await dbConnect();

    const permission = await Permission.findById(id, null, { bypassTenant: true });
    if (!permission) {
      return Response.json({ error: 'Permission request not found' }, { status: 404 });
    }

    if (permission.userId.toString() !== session.user.id) {
      return Response.json({ error: 'Unauthorized' }, { status: 403 });
    }

    if (permission.status !== 'Pending Approval') {
      return Response.json({ error: 'Only pending permission requests can be edited.' }, { status: 400 });
    }

    const permissionDate = new Date(date);
    const year = permissionDate.getFullYear();
    const month = permissionDate.getMonth() + 1;

    const { syncPermissionBalance } = await import('@/lib/attendanceUtils');
    const balance = await syncPermissionBalance(session.user.id, year, month, session.user.companyId);

    if (duration > balance.remainingMinutes) {
      return Response.json(
        { error: `Requested duration exceeds your remaining balance for this month (${balance.remainingMinutes} mins left).` },
        { status: 400 }
      );
    }

    permission.date = permissionDate;
    permission.fromTime = fromTime;
    permission.toTime = toTime;
    permission.duration = duration;
    permission.reason = reason;
    permission.pendingMinutes = duration;

    await permission.save({ bypassTenant: true } as any);

    return Response.json({ message: 'Permission updated successfully', permission }, { status: 200 });
  } catch (error: any) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { id } = await params;
    await dbConnect();

    const permission = await Permission.findById(id, null, { bypassTenant: true });
    if (!permission) {
      return Response.json({ error: 'Permission request not found' }, { status: 404 });
    }

    if (permission.userId.toString() !== session.user.id) {
      return Response.json({ error: 'Unauthorized' }, { status: 403 });
    }

    if (permission.status !== 'Pending Approval') {
      return Response.json({ error: 'Only pending permission requests can be deleted.' }, { status: 400 });
    }

    await Permission.deleteOne({ _id: id }, { bypassTenant: true });

    return Response.json({ message: 'Permission deleted successfully' }, { status: 200 });
  } catch (error: any) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}

