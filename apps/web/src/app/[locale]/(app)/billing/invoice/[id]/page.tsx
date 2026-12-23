import { InvoiceScreen } from '@/features/billing/invoice-screen';

export default async function InvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <InvoiceScreen paymentId={id} />;
}
