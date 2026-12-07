import { useEffect, useRef, useState } from 'react';
import type { AgoraLauncher } from '../../src/shared/protocol';
import { send } from '../conn';
import { agoraLauncherRequested, useStore } from '../store';
import './agora.css';

const NOW: Record<AgoraLauncher, string> = {
  tiller: 'Agora’s “agents on” and Assign launch Tiller nodes.',
  other: 'Another command launches Agora’s agents.',
  none: 'The Agora desktop app launches its agents.',
};

/** Whether Tiller is Agora's launcher. Applied at once by the daemon (it writes launch.json), so it is not part of the settings form. */
export function AgoraLauncherChoice() {
  const agora = useStore((s) => s.agora);
  const req = useStore((s) => s.agoraLauncherReq);
  const connected = useStore((s) => s.connected);
  const [confirm, setConfirm] = useState(false);
  const box = useRef<HTMLInputElement>(null);
  /** Focus goes back to the checkbox once the dialog closes and the checkbox is enabled again. */
  const restore = useRef(false);
  const disabled = !connected || !agora?.available || !agora.launcher || !!req?.busy || confirm;
  useEffect(() => { if (restore.current && !disabled) { restore.current = false; box.current?.focus(); } });
  if (!agora?.available) return null;
  const { launcher, launcherCommand: command } = agora;
  const close = () => { restore.current = true; setConfirm(false); };
  const set = (enable: boolean) => { close(); agoraLauncherRequested(); send({ t: 'agoraLauncher', enable }); };
  const toggle = (enable: boolean) => (enable && launcher === 'other' ? setConfirm(true) : set(enable));
  return <div className="agora-launcher">
    <label><input ref={box} type="checkbox" checked={launcher === 'tiller'} disabled={disabled}
      onChange={(e) => toggle(e.target.checked)} /> Agora launcher</label>
    <small role="status">{req?.busy ? 'Saving…' : launcher ? NOW[launcher] : 'Reading Agora’s launcher…'}</small>
    {launcher === 'tiller' && command && <small title={command.join(' ')}>Runs {command[3]}</small>}
    {launcher === 'tiller' && agora.launcherMissing && <small className="warn" role="alert">That tl no longer exists. Turn the launcher off and on to write this checkout’s.</small>}
    <small>Agora picks a change up only when its daemon restarts; toggling “agents on” in Agora before then undoes it.</small>
    {req?.error && <small className="warn" role="alert">{req.error}</small>}
    {confirm && <div className="agora-launcher-confirm" role="alertdialog" aria-label="Replace Agora's launcher"
      onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } }}>
      <span>Replace the other launcher; Tiller keeps a backup.</span>
      <button type="button" className="btn" autoFocus onClick={close}>Cancel</button>
      <button type="button" className="btn primary" onClick={() => set(true)}>Replace</button>
    </div>}
  </div>;
}
