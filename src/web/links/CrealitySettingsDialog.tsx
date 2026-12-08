import { useEffect, useRef, useState } from 'react';
import { callAction } from '../api';
import { ModalDialog } from '../components/ModalDialog';
import { exposeGlobal, showMessage } from '../page';

declare global {
  interface Window {
    openCrealitySettings?: () => void;
  }
}

/** creality-account-status (src/server/creality-account.js): never the token. */
interface CrealityStatus {
  signedIn: boolean;
  account: string | null;
  name: string | null;
  /** Creality turned the sign-in down: sign in again. */
  expired: boolean;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Settings → Creality Cloud: the sign-in Add Links, the details panel and the backup queue download
 * Creality Cloud models with (email and password of a Creality account). The JusttPrint backend keeps
 * the sign-in for the whole server; the password is not kept. Registers window.openCrealitySettings.
 */
export function CrealitySettingsDialog() {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [status, setStatus] = useState<CrealityStatus | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(
    () =>
      exposeGlobal('openCrealitySettings', () => {
        setPassword('');
        setError('');
        callAction<CrealityStatus>('creality-account-status')
          .then((now) => {
            setStatus(now);
            if (now.account) setEmail(now.account);
          })
          .catch(() => setStatus(null))
          .finally(() => {
            if (!dialogRef.current?.open) dialogRef.current?.showModal();
          });
      }),
    []
  );

  async function signIn() {
    setBusy(true);
    setError('');
    try {
      setStatus(await callAction<CrealityStatus>('creality-sign-in', { account: email, password }));
      setPassword('');
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    setBusy(true);
    try {
      setStatus(await callAction<CrealityStatus>('creality-sign-out'));
      await showMessage('Creality Cloud', 'Signed out. Creality Cloud links are added as online models until you sign in again.');
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  const who = status?.name && status.account ? `${status.name} (${status.account})` : status?.account || status?.name || '';
  return (
    <ModalDialog
      id="creality-settings-dialog"
      title="Creality Cloud"
      dialogRef={dialogRef}
      footer={
        <>
          <button type="button" id="creality-sign-in" className="is-primary" disabled={busy || !email.trim() || !password} onClick={() => void signIn()}>
            Sign In
          </button>
          {status?.signedIn && (
            <button type="button" id="creality-sign-out" disabled={busy} onClick={() => void signOut()}>
              Sign Out
            </button>
          )}
          <button type="button" onClick={() => dialogRef.current?.close()}>
            Close
          </button>
        </>
      }
    >
      <div className="settings-group">
        <h4>Sign-in for downloads</h4>
        <p className="setting-description" id="creality-account-status">
          {!status?.signedIn
            ? 'Not signed in: Creality Cloud links are added as online models, without their files.'
            : status.expired
              ? `The sign-in of ${who} expired: sign in again to download.`
              : `Signed in as ${who}: Add Links, the details panel and the backup queue download Creality Cloud files.`}
        </p>
        <div className="form-group">
          <label htmlFor="creality-email">Email</label>
          <input type="email" id="creality-email" autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} />
        </div>
        <div className="form-group">
          <label htmlFor="creality-password">Password</label>
          <input
            type="password"
            id="creality-password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && email.trim() && password) void signIn();
            }}
          />
          <p className="setting-description">
            The email and password of your Creality Cloud account. The password is sent to Creality only and not kept; the JusttPrint backend keeps the sign-in
            and never shows it. Paid models are not downloaded.
          </p>
        </div>
        {error && (
          <p className="setting-description" role="alert" id="creality-sign-in-error">
            {error}
          </p>
        )}
      </div>
    </ModalDialog>
  );
}
