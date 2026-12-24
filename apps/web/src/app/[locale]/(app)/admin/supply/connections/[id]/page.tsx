import { ConnectionScreen } from '@/features/admin/supply/connection-screen';

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  return <ConnectionScreen id={(await params).id} />;
}
