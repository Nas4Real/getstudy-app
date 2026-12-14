'use client';

import { useEffect } from 'react';

let registered: Promise<void> | undefined;

function ensureIconsRegistered(): Promise<void> {
  if (!registered) {
    registered = (async () => {
      // Load the local Lucide collection BEFORE defining <iconify-icon> so custom
      // element upgrades never fire external network requests to api.iconify.design.
      const collection = await import('@iconify-json/lucide');
      const iconify = await import('iconify-icon');
      // Disable Iconify's built-in HTTP fallback transport completely so even
      // unknown icon names never trigger external requests blocked by CSP.
      iconify._api.setAPIModule('', {
        prepare: () => [],
        send: () => {},
      });
      iconify.setCustomIconsLoader(() => null, 'lucide');
      iconify.addCollection(collection.icons);
    })().catch((error) => {
      // Allow subsequent mounts to retry if a dynamic chunk load transiently failed.
      registered = undefined;
      throw error;
    });
  }
  return registered;
}

export function IconRegistry() {
  useEffect(() => {
    void ensureIconsRegistered().catch(() => {});
  }, []);
  return null;
}
