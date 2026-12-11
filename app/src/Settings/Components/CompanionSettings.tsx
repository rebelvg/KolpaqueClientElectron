import React, { useEffect, useRef, useState } from 'react';
import styled from 'styled-components';

interface CompanionStatus {
  activeId: string | null;
  pendingId: string | null;
  subscribed: boolean;
}

interface Invitation {
  code: string;
  qrCode: string;
  expiresAt: string;
}

async function invoke<T>(channel: string, value?: string): Promise<T> {
  const { result, error } = await window.electronAPI.invoke<{
    result: T;
    error?: string;
  }>(channel, value);

  if (error) {
    throw new Error(error);
  }

  return result;
}

export default function CompanionSettings() {
  const [status, setStatus] = useState<CompanionStatus>();
  const [connectionError, setConnectionError] = useState(false);
  const [invitation, setInvitation] = useState<Invitation>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const statusRequest = useRef(0);

  async function refresh() {
    const request = ++statusRequest.current;

    try {
      const current = await invoke<CompanionStatus>('companion_status');

      if (request !== statusRequest.current) {
        return;
      }
      setStatus(current);
      setConnectionError(false);
      if (!current.pendingId) {
        setInvitation(undefined);
      }
    } catch {
      if (request === statusRequest.current) {
        setConnectionError(true);
      }
    }
  }

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (!running.current) {
        void refresh();
      }
    }, 5000);

    return () => {
      statusRequest.current++;
      window.clearInterval(timer);
    };
  }, []);

  async function run(action: () => Promise<void>) {
    if (running.current) {
      return;
    }
    running.current = true;
    statusRequest.current++;
    setBusy(true);
    setMessage('');
    try {
      await action();
      await refresh();
    } catch (error) {
      setMessage(String(error instanceof Error ? error.message : error));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  let label = 'No phone paired';

  if (connectionError) {
    label = 'Could not reach the companion relay';
  } else if (!status) {
    label = 'Checking phone connection…';
  } else if (status.pendingId) {
    label = 'Waiting for the phone to enable notifications';
  } else if (status.subscribed) {
    label = 'Phone paired';
  } else if (status.activeId) {
    label = 'Phone paired. Enable notifications on the phone.';
  }

  return (
    <Panel>
      <h2>Phone Companion</h2>
      <p role="status">{label}</p>
      <p>Keep Kolpaque running on this computer to receive live alerts.</p>
      <button
        type="button"
        disabled={busy}
        onClick={() => void run(() => invoke('companion_open'))}
      >
        Open companion
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() =>
          void run(async () => {
            setInvitation(await invoke<Invitation>('companion_pair'));
          })
        }
      >
        {status?.activeId ? 'Pair another phone' : 'Pair phone'}
      </button>
      {invitation && (
        <div className="invitation">
          <p>Open the companion on your phone and tap Scan pairing QR code.</p>
          <img
            src={invitation.qrCode}
            alt="Phone pairing QR code"
            className="pairing-qr"
          />
          <p>
            Code expires at{' '}
            {new Date(invitation.expiresAt).toLocaleTimeString([], {
              hour: 'numeric',
              minute: '2-digit',
            })}
            .
          </p>
          <details>
            <summary>Pair manually</summary>
            <textarea
              aria-label="Manual pairing code"
              readOnly
              value={invitation.code}
              onFocus={(event) => event.target.select()}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await invoke('companion_copy', invitation.code);
                  setMessage('Pairing code copied.');
                })
              }
            >
              Copy pairing code
            </button>
          </details>
        </div>
      )}
      <button
        type="button"
        disabled={busy || !status?.subscribed}
        onClick={() =>
          void run(async () => {
            await invoke('companion_test');
            setMessage('Test notification sent.');
          })
        }
      >
        Send test notification
      </button>
      {(status?.activeId || status?.pendingId || invitation) && (
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await invoke('companion_disconnect');
              setInvitation(undefined);
            })
          }
        >
          Disconnect phone
        </button>
      )}
      {message && <p role="status">{message}</p>}
    </Panel>
  );
}

const Panel = styled.section`
  display: grid;
  padding: 14px;
  gap: 10px;
  color: ${(props) => props.theme.client.color};

  h2,
  p {
    margin: 0;
  }

  h2 {
    font-size: 16px;
  }

  .invitation {
    display: grid;
    gap: 6px;
  }

  .pairing-qr {
    display: block;
    width: min(100%, 300px);
    height: auto;
    justify-self: center;
  }

  summary {
    cursor: pointer;
  }

  textarea,
  button {
    box-sizing: border-box;
    width: 100%;
    border: 1px solid ${(props) => props.theme.outline};
    border-radius: 4px;
    background: ${(props) => props.theme.client.bg};
    color: inherit;
    padding: 8px;
  }

  textarea {
    min-height: 65px;
    resize: vertical;
    overflow-wrap: anywhere;
  }

  button:enabled {
    cursor: pointer;
  }

  button:disabled {
    opacity: 0.6;
  }
`;
