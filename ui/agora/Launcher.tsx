import { useState } from 'react';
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
  if (!agora?.available) return null;
  const launcher = agora.launcher;
  const set = (enable: boolean) => { setConfirm(false); agoraLauncherRequested(); send({ t: 'agoraLauncher', enable }); };
  const toggle = (enable: boolean) => (enable && launcher === 'other' ? setConfirm(true) : set(enable));
  return <div className="agora-launcher">
    <label><input type="checkbox" checked={launcher === 'tiller'} disabled={!connected || !launcher || !!req?.busy || confirm}
      onChange={(e) => toggle(e.target.checked)} /> Agora launcher</label>
    <small role="status">{req?.busy ? 'Saving…' : launcher ? NOW[launcher] : 'Reading Agora’s launcher…'}</small>
    {req?.error && <small className="warn" role="alert">{req.error}</small>}
    {confirm && <div className="agora-launcher-confirm" role="alertdialog" aria-label="Replace Agora's launcher">
      <span>Replace the other launcher; Tiller keeps a backup.</span>
      <button type="button" className="btn" onClick={() => setConfirm(false)}>Cancel</button>
      <button type="button" className="btn primary" onClick={() => set(true)}>Replace</button>
    </div>}
  </div>;
}
