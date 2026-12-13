import { requireWorkspaceUser } from '@/lib/workspace/requireWorkspaceUser';
import { Setup } from './Setup';

export default async function OnboardingPage() {
  const user = await requireWorkspaceUser();
  return <Setup key={user.id} ownerId={user.id} name={user.name} />;
}
