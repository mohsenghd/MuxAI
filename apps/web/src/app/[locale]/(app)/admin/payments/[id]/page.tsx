import { AdminInvoiceScreen } from '@/features/billing/invoice-screen';

export default async function AdminInvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <AdminInvoiceScreen paymentId={id} />;
}
