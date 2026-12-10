export function health(service: string) {
  return { service, status: 'ok', mode: 'sandbox' } as const;
}
export function readiness(service: string, ready: boolean) {
  return { service, status: ready ? 'ready' : 'not_ready', mode: 'sandbox' } as const;
}
