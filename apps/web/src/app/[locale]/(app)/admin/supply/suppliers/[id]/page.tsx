import { SupplierScreen } from '@/features/admin/supply/supplier-screen';

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <SupplierScreen id={id} />;
}
