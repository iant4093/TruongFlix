import { useLibraryStore } from '../store/useLibraryStore';
import type { Profile } from '../types/media';
import { verifyAnyPin, verifyPin } from './pin';

/** Switches profile, asking for that profile's PIN first when it has one. */
export function switchProfileGuarded(id: number) {
  const { profiles, activeProfile, switchProfile, setPinRequest, profileGate } = useLibraryStore.getState();
  const target = profiles.find((p) => p.id === id);
  if (!target) return;
  // At the "Who's watching?" screen the current profile hasn't been confirmed yet.
  const alreadyIn = target.id === activeProfile?.id && !profileGate;
  if (!target.pin || alreadyIn) return void switchProfile(id);
  setPinRequest({
    title: `Enter ${target.name}’s PIN`,
    subtitle: 'This profile is locked.',
    check: (pin) => verifyPin(target.pin, pin),
    then: () => void switchProfile(id),
  });
}

export function isAdmin(profile: Profile | null | undefined) {
  return profile?.role === 'admin' && profile.maturity === 'all';
}

/** Profile management from the picker always requires an administrator PIN. */
export function guardAdult(action: () => void, opts: { atGate?: boolean } = {}) {
  const { profiles, activeProfile, profileGate, setPinRequest } = useLibraryStore.getState();
  if (!opts.atGate) {
    if (isAdmin(activeProfile) && !profileGate) action();
    return;
  }
  const admins = profiles.filter(p => isAdmin(p) && p.pin);
  if (!admins.length) return;
  setPinRequest({
    title: 'Enter an admin PIN',
    subtitle: 'Only administrators can manage profiles.',
    check: pin => verifyAnyPin(admins.map(p => p.pin), pin),
    then: () => {
      const current = useLibraryStore.getState();
      if (current.activeProfile?.id === activeProfile?.id && current.profileGate === profileGate && current.profiles === profiles) action();
    },
  });
}
