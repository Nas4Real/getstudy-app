'use client';

import { useEffect } from 'react';

export function IconRegistry() {
  useEffect(() => {
    void Promise.all([import('iconify-icon'), import('@iconify-json/lucide')]).then(([module, collection]) => {
      module.addCollection(collection.icons);
    });
  }, []);
  return null;
}
