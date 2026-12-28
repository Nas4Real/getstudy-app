import React from 'react';
import { AlulaLanding } from './alula/AlulaLanding';
import type { LandingSignedInUser } from './HomeClient';

interface LandingPageIndexProps {
  user?: LandingSignedInUser | null;
  signingOut?: boolean;
  signOutError?: string;
  onNavigateApp?: () => void;
  onNavigateSettings?: () => void;
  onStartOnboarding?: (userName?: string) => void;
  onSignOut?: () => boolean | void | Promise<boolean | void>;
}

export const LandingPageIndex: React.FC<LandingPageIndexProps> = ({
  user,
  signingOut,
  signOutError,
  onNavigateApp,
  onNavigateSettings,
  onStartOnboarding,
  onSignOut,
}) => {
  return (
    <AlulaLanding
      user={user}
      signingOut={signingOut}
      signOutError={signOutError}
      onNavigateApp={onNavigateApp}
      onNavigateSettings={onNavigateSettings}
      onStartOnboarding={onStartOnboarding}
      onSignOut={onSignOut}
    />
  );
};

export default LandingPageIndex;
