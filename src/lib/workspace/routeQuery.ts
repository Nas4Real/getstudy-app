export interface WorkspaceRouteProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export async function readWorkspaceQuery(searchParams: WorkspaceRouteProps['searchParams']) {
  const query = await searchParams;
  return (name: string) => {
    const value = query[name];
    return typeof value === 'string' ? value : undefined;
  };
}
