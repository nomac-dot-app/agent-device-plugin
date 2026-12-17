export const provider = 'nomac';
export const args = ['--platform', 'ios', '--device', 'iphone-duo'];
export function environment(endpoint) {
  return { NOMAC_API_KEY: 'nmk_test', NOMAC_API_URL: endpoint };
}
/** The one endpoint `connect nomac`'s verification calls; anything else is a request it must not make. */
export function respond(url, rejectCredentials) {
  if (new URL(url, 'http://fixture').pathname !== '/api/v1/simulator/sessions')
    return { status: 404, body: { error: { code: 'not_found', message: 'No route.' } } };
  return rejectCredentials
    ? { status: 401, body: { error: { code: 'unauthorized', message: 'Invalid API key.' } } }
    : { body: { sessions: [], limit: 100 } };
}
export const userAgentPattern = /^agent-device-cli\/\d+\.\d+\.\d+/;
