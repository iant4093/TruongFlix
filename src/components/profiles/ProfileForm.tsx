import { useState, useEffect } from 'react';
import { ChevronDown } from 'lucide-react';
import { motion } from 'framer-motion';
import type { Maturity, Profile, ProfileInput } from '../../types/media';
import { allDownloads, downloadFlags } from '../../lib/downloadAccess';
import { MATURITY_LABEL } from '../../store/selectors';
import ProfileAvatar from '../common/ProfileAvatar';
import Dropdown from '../common/Dropdown';
import { errorMessage } from '../../lib/errors';
import { PROFILE_COLORS, nextProfileColor } from '../../lib/profileColors';

const MATURITY_HINT: Record<Maturity, string> = {
  all: 'Every title in your library.',
  teen: 'Up to PG-13 and TV-14. Unrated titles are hidden.',
  kids: 'Only G, PG, TV-Y, TV-Y7, TV-G and TV-PG. Unrated titles are hidden.',
};

const LIMITS: [number, string][] = [
  [0, 'No limit'],
  [30, '30 min'],
  [60, '1 hour'],
  [90, '1½ hours'],
  [120, '2 hours'],
  [180, '3 hours'],
];
const TIMES = Array.from({ length: 48 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`);
const chip = (on: boolean) => `rounded-full border px-3 py-1.5 text-sm ${on ? 'border-white bg-white text-black' : 'border-white/30 text-nf-secondary hover:text-white'}`;

export default function ProfileForm({ profiles, profile, onDone, onDirty, submit, remove }: {
  profiles: Profile[];
  profile: Profile | null;
  onDone: () => void;
  onDirty?: (dirty: boolean) => void;
  submit: (data: ProfileInput) => Promise<void>;
  remove?: () => void;
}) {
  const [error, setError] = useState('');
  const [name, setName] = useState(profile?.name ?? '');
  const [color, setColor] = useState(profile?.color ?? nextProfileColor(profiles.map((p) => p.color)));
  const [maturity, setMaturity] = useState<Maturity>(profile?.maturity ?? 'all');
  const role = profile?.role ?? 'user';
  const [mask, setMask] = useState(profile?.download_mask ?? allDownloads);
  const [dailyLimit, setDailyLimit] = useState(profile?.daily_limit ?? 0);
  const [bedtime, setBedtime] = useState(profile?.bedtime ?? '');
  const [showLimits, setShowLimits] = useState(!!(profile?.daily_limit || profile?.bedtime));
  const [wakeTime, setWakeTime] = useState(profile?.wake_time || '07:00');
  // The saved PIN is only stored hashed: it stays unless a new one is typed or it is removed.
  const [pin, setPin] = useState('');
  const [keepPin, setKeepPin] = useState(!!profile?.pin);

  const [saving, setSaving] = useState(false);
  const dirty = mask !== (profile?.download_mask ?? allDownloads) ||
    name !== (profile?.name ?? '') ||
    (!!profile && color !== profile.color) ||
    maturity !== (profile?.maturity ?? 'all') ||
    dailyLimit !== (profile?.daily_limit ?? 0) ||
    bedtime !== (profile?.bedtime ?? '') ||
    wakeTime !== (profile?.wake_time || '07:00') ||
    pin !== '' ||
    keepPin !== !!profile?.pin;
  useEffect(() => {
    onDirty?.(dirty);
    return () => onDirty?.(false);
  }, [dirty, onDirty]);
  // A PIN of 1–3 digits used to be dropped without a word, leaving the profile unlocked.
  const needsPin = role === 'admin' && (!profile || profiles.length > 1) && !keepPin;
  const pinIncomplete = (needsPin || pin.length > 0) && pin.length < 4;
  const save = async () => {
    if (saving || pinIncomplete) return;
    const clean = name.trim();
    if (!clean) return;
    const input: ProfileInput = {
      name: clean,
      color,
      maturity, role, download_mask: mask,
      daily_limit: dailyLimit,
      bedtime,
      wake_time: wakeTime,
      pin: /^\d{4}$/.test(pin) ? pin : keepPin && profile ? profile.pin : '',
    };
    setSaving(true);
    try {
      await submit(input);
      onDone();
    } catch (e) {
      setError(errorMessage(e));
      setSaving(false);
    }
  };

  return (
    <motion.div key="editor" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="w-full max-w-[640px]">
      <h1 className="text-3xl sm:text-5xl font-medium">{profile ? 'Edit Profile' : 'Add Profile'}</h1>
      <div className="mt-6 flex flex-col sm:flex-row gap-6 border-y border-white/15 py-6">
        <ProfileAvatar color={color} maturity={maturity} size={120} className="max-sm:!size-16" />
        <div className="min-w-0 flex-1 space-y-5 px-1">
          <input
            autoFocus
            aria-label="Profile name"
            value={name}
            maxLength={24}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && save()}
            placeholder="Name"
            className="w-full rounded-lg border border-white/25 bg-white/10 px-3 py-2 text-lg focus:border-white text-white outline-none placeholder:text-white/60"
          />
          <div>
            <div className="mb-2 text-sm text-nf-secondary">Colour</div>
            <div role="group" aria-label="Profile colour" className="flex flex-wrap gap-2 p-1">
              {PROFILE_COLORS.map((c) => (
                <button
                  key={c}
                  onClick={() => setColor(c)}
                  aria-label={`Colour ${c}`}
                  aria-pressed={c === color}
                  className={`h-8 w-8 shrink-0 rounded transition ${c === color ? 'ring-2 ring-white ring-offset-2 ring-offset-nf-bg' : 'opacity-80 hover:opacity-100'}`}
                  style={{ background: c }}
                />
              ))}
            </div>
          </div>
          <div>
            <div className="mb-2 text-sm text-nf-secondary">Maturity rating</div>
            <div role="group" aria-label="Maturity rating" className="flex flex-wrap gap-2">
              {(['all', 'teen', 'kids'] as Maturity[]).map((m) => (
                <button
                  key={m}
                  aria-pressed={m === maturity}
                  disabled={role === 'admin' && m !== 'all'} onClick={() => setMaturity(m)}
                  className={`rounded-full border px-3 py-1.5 text-sm ${m === maturity ? 'border-white bg-white text-black' : 'border-white/30 text-nf-secondary hover:text-white'}`}
                >
                  {MATURITY_LABEL[m]}
                </button>
              ))}
            </div>
            <p className="mt-2 text-xs text-nf-muted">{MATURITY_HINT[maturity]}</p>
            {role === 'admin' ? <p className="mt-3 text-sm">Admin · Full access</p> : maturity !== 'all' ?
              <p className="mt-3 text-sm text-nf-secondary">Downloads are off for kids and teens.</p> :
              <fieldset className="mt-4">
                <legend className="mb-2 text-sm text-nf-secondary">Allow downloads</legend>
                <div className="flex flex-wrap gap-2">
                  {(['movie', 'tv', 'music'] as const).map((kind, i) => {
                    const flag = downloadFlags[kind];
                    return <button key={kind} type="button" aria-pressed={!!(mask & flag)} className={chip(!!(mask & flag))}
                      onClick={() => setMask(value => value ^ flag)}>{['Movies', 'TV shows', 'Music'][i]}</button>;
                  })}
                </div>
              </fieldset>}
            {/* Restrictions only hold while the grown-up profiles are locked: otherwise a child just switches profile. */}
            {maturity !== 'all' && !profiles.some((p) => p.maturity === 'all' && p.pin) && (
              <p role="note" className="mt-2 rounded border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-100">
                Add a PIN to an All Maturity Ratings profile too. Without one, this profile’s limits can be skipped by switching to that profile.
              </p>
            )}
          </div>
          <button type="button" aria-expanded={showLimits} onClick={() => setShowLimits(value => !value)}
            className="flex w-full items-center justify-between rounded-lg bg-white/[0.06] px-3 py-2.5 text-sm hover:bg-white/10">
            Viewing limits
            <ChevronDown size={18} className={showLimits ? 'rotate-180' : ''} />
          </button>
          {showLimits && <>
            <div>
              <div className="mb-2 text-sm text-nf-secondary">Daily viewing limit</div>
              <div role="group" aria-label="Daily viewing limit" className="flex flex-wrap gap-2">
                {LIMITS.map(([m, label]) => (
                  <button key={m} aria-pressed={dailyLimit === m} onClick={() => setDailyLimit(m)} className={chip(dailyLimit === m)}>
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span className="text-nf-secondary">Bedtime</span>
              <Dropdown
                value={bedtime}
                onChange={setBedtime}
                ariaLabel="Bedtime"
                options={[{ value: '', label: 'No bedtime' }, ...TIMES.filter((t) => t >= '18:00').map((t) => ({ value: t, label: t }))]}
              />
              {bedtime && (
                <>
                  <span className="text-nf-secondary">until</span>
                  <Dropdown
                    value={wakeTime}
                    onChange={setWakeTime}
                    ariaLabel="Wake time"
                    options={TIMES.filter((t) => t >= '05:00' && t <= '10:00').map((t) => ({ value: t, label: t }))}
                  />
                </>
              )}
            </div>
          </>}
          <div>
            <div className="mb-2 text-sm text-nf-secondary">Profile lock</div>
            <div className="flex items-center gap-3">
              <input
                type="password"
                autoComplete="off"
                aria-label="Profile PIN"
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                inputMode="numeric"
                maxLength={4}
                placeholder={keepPin ? 'New PIN' : '4-digit PIN'}
                className="w-36 rounded-lg border border-white/25 focus:border-white bg-nf-cardHover px-3 py-1.5 tracking-[0.4em] text-white outline-none placeholder:tracking-normal placeholder:text-white/50"
              />
              {(pin || keepPin) && (
                <button onClick={() => { setPin(''); setKeepPin(false); }} className="text-xs text-nf-muted hover:text-white">
                  Remove PIN
                </button>
              )}
            </div>
            {pinIncomplete && <p className="mt-2 text-xs text-nf-red">A PIN needs 4 digits.</p>}
            <p className="mt-2 text-xs text-nf-muted">
              {keepPin && !pin && 'A PIN is set. Type a new one to change it. '}
              {role === 'admin' ? 'A PIN protects admin access and is required before adding family members.' : 'Asked when switching to this profile.'}
            </p>
          </div>
        </div>
      </div>
      {error && <p role="alert" className="mt-4 text-red-300">{error}</p>}
      <div className="mt-8 flex flex-wrap gap-3">
        <button onClick={save} disabled={saving || pinIncomplete || !name.trim()} className="nf-btn-play px-8 py-2 text-lg disabled:opacity-50">
          {saving ? 'Saving…' : profile ? 'Save changes' : 'Create profile'}
        </button>
        <button disabled={saving} onClick={onDone} className="nf-btn-info px-8 py-2 text-lg">
          Cancel
        </button>
        {profile && remove && (
          <button onClick={remove} className="nf-btn-info ml-auto py-2 text-lg text-red-300">
            Delete Profile
          </button>
        )}
      </div>
    </motion.div>
  );
}
