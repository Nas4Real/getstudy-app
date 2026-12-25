import { notFound } from 'next/navigation';
import { AiPageVariantShowcase } from '@/components/ai/AiPageVariantShowcase';
import { requireWorkspaceUser } from '@/lib/workspace/requireWorkspaceUser';

export default async function AiPageVariantsRoute() {
  if (process.env.NODE_ENV !== 'development') {
    notFound();
  }
  await requireWorkspaceUser();
  return <AiPageVariantShowcase />;
}
