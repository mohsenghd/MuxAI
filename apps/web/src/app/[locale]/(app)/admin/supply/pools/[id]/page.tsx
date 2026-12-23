import { PoolScreen } from '@/features/admin/supply/pools-screen';

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <PoolScreen id={id} />;
}
