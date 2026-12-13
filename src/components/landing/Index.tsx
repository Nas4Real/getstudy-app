import React from 'react';
import { AlulaLanding } from './alula/AlulaLanding';

interface LandingPageIndexProps {
  onNavigateApp?: () => void;
  onStartOnboarding?: (userName?: string) => void;
}

export const LandingPageIndex: React.FC<LandingPageIndexProps> = ({ onNavigateApp, onStartOnboarding }) => {
  return <AlulaLanding onNavigateApp={onNavigateApp} onStartOnboarding={onStartOnboarding} />;
};

export default LandingPageIndex;
