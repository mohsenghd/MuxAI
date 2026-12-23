import { AgreementScreen } from '@/features/admin/supply/agreement-screen';

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <AgreementScreen id={id} />;
}
