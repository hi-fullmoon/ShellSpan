import type { DetectedRemotePort } from '@/lib/terminal/detected-remote-ports';
import { invokeOpenUrl } from '@/lib/ipc/tauri';
import { t } from '@/locales';
import { isPortForwardActive, usePortForwardStore } from '@/stores/portForwardStore';
import { useProfileStore } from '@/stores/profileStore';
import { useToastStore } from '@/stores/toastStore';

const DETECTED_PORT_CONFIG_PREFIX = 'detected-port:';
const OPEN_AFTER_FORWARD_TIMEOUT_MS = 15_000;
const NEW_PORT_TOAST_DURATION_MS = 6_000;

export function detectedPortConfigId(port: number): string {
  return `${DETECTED_PORT_CONFIG_PREFIX}${port}`;
}

export function parseDetectedPortFromConfigId(configId: string): number | undefined {
  if (!configId.startsWith(DETECTED_PORT_CONFIG_PREFIX)) return undefined;
  const parsed = Number(configId.slice(DETECTED_PORT_CONFIG_PREFIX.length));
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535 ? parsed : undefined;
}

export function openDetectedRemotePortInBrowser(
  detected: Pick<DetectedRemotePort, 'port' | 'scheme'>,
): void {
  const url = `${detected.scheme}://127.0.0.1:${detected.port}`;
  void invokeOpenUrl(url).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    useToastStore.getState().addToast(message, 'error');
  });
}

function waitAndOpenWhenRunning(
  profileId: string,
  configId: string,
  detected: Pick<DetectedRemotePort, 'port' | 'scheme'>,
): void {
  const existing = usePortForwardStore.getState().runtimes.find((runtime) => (
    runtime.profileId === profileId && runtime.configId === configId
  ));
  if (existing?.status === 'running') {
    openDetectedRemotePortInBrowser(detected);
    return;
  }

  let settled = false;
  const finish = (): void => {
    if (settled) return;
    settled = true;
    window.clearTimeout(timer);
    unsubscribe();
  };

  const unsubscribe = usePortForwardStore.subscribe((state) => {
    const runtime = state.runtimes.find((item) => (
      item.profileId === profileId && item.configId === configId
    ));
    if (!runtime) return;
    if (runtime.status === 'running') {
      finish();
      openDetectedRemotePortInBrowser(detected);
    } else if (runtime.status === 'failed' || runtime.status === 'stopped') {
      finish();
    }
  });

  const timer = window.setTimeout(finish, OPEN_AFTER_FORWARD_TIMEOUT_MS);
}

export async function startDetectedRemotePortForward(
  session: { sessionId: string; profileId?: string },
  detected: Pick<DetectedRemotePort, 'port' | 'scheme'>,
  options?: { openBrowserOnRunning?: boolean },
): Promise<boolean> {
  if (!session.profileId) return false;
  const profile = useProfileStore.getState().getProfile(session.profileId);
  if (!profile) {
    useToastStore.getState().addToast(t('portForward.error.title'), 'error');
    return false;
  }

  const configId = detectedPortConfigId(detected.port);
  const started = await usePortForwardStore.getState().startRule(
    profile,
    {
      id: configId,
      name: `Port ${detected.port}`,
      kind: 'local',
      localPort: detected.port,
      remoteHost: '127.0.0.1',
      remotePort: detected.port,
      autoStart: false,
    },
    'manual',
    `terminal:${session.sessionId}`,
  );
  if (!started) return false;

  if (options?.openBrowserOnRunning) {
    waitAndOpenWhenRunning(profile.id, configId, detected);
  }
  return true;
}

export async function stopDetectedRemotePortForward(operationId: string): Promise<void> {
  await usePortForwardStore.getState().stop(operationId);
}

export function notifyNewDetectedRemotePort(
  session: { sessionId: string; profileId?: string; status: string },
  detected: DetectedRemotePort,
): void {
  if (session.status !== 'connected' || !session.profileId || detected.isBaseline) return;

  const configId = detectedPortConfigId(detected.port);
  const alreadyActive = usePortForwardStore.getState().runtimes.some((runtime) => (
    runtime.profileId === session.profileId
    && runtime.configId === configId
    && isPortForwardActive(runtime)
  ));
  if (alreadyActive) return;

  const message = detected.processName
    ? t('terminal.detectedPort.labelWithProcess', {
        port: detected.port,
        process: detected.processName,
      })
    : t('terminal.detectedPort.label', { port: detected.port });

  const toastStore = useToastStore.getState();
  if (toastStore.toasts.some((toast) => toast.message === message)) return;

  toastStore.addToast(
    message,
    'info',
    NEW_PORT_TOAST_DURATION_MS,
    {
      label: t('terminal.detectedPort.forwardAndOpen'),
      onClick: () => {
        void startDetectedRemotePortForward(session, detected, { openBrowserOnRunning: true });
      },
    },
    t('terminal.detectedPort.toastDescription', { port: detected.port }),
  );
}
