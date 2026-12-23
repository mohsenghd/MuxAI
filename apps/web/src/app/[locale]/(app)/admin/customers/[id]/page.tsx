import { AdminWorkspaceScreen } from '@/features/admin/workspace-screen';

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <AdminWorkspaceScreen id={id} />;
}
