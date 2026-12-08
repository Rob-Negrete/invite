import {setTimeout as delay} from 'node:timers/promises';

const {RENDER_API_KEY, RENDER_SERVICE_ID, GITHUB_SHA, API_ORIGIN} = process.env;
if (!RENDER_API_KEY || !/^srv-[a-z0-9]+$/.test(RENDER_SERVICE_ID ?? '') ||
    !/^[a-f0-9]{40}$/.test(GITHUB_SHA ?? '')) {
  throw new Error('Configure RENDER_API_KEY and RENDER_SERVICE_ID for the Render service.');
}
const healthUrl = new URL('/api/health', API_ORIGIN);
if (healthUrl.protocol !== 'https:' || !healthUrl.hostname.endsWith('.onrender.com') ||
    healthUrl.origin !== API_ORIGIN) {
  throw new Error('Set API_ORIGIN to the HTTPS Render origin.');
}

const deploys = `https://api.render.com/v1/services/${RENDER_SERVICE_ID}/deploys`;
const headers = {
  Authorization: `Bearer ${RENDER_API_KEY}`,
  Accept: 'application/json',
  'Content-Type': 'application/json'
};

async function renderRequest(url, options) {
  const response = await fetch(url, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
    ...options
  });
  if (!response.ok) throw new Error(`Render API returned HTTP ${response.status}.`);
  return response.json();
}

let deployment = await renderRequest(deploys, {
  method: 'POST',
  body: JSON.stringify({commitId: GITHUB_SHA})
});
if (typeof deployment.id !== 'string' || !/^dep-[a-z0-9]+$/.test(deployment.id)) {
  throw new Error('Render returned no valid deployment ID.');
}

const deploymentUrl = `${deploys}/${deployment.id}`;
const pending = new Set(['created', 'queued', 'build_in_progress', 'pre_deploy_in_progress', 'update_in_progress']);
const deadline = Date.now() + 12 * 60 * 1000;
while (pending.has(deployment.status) && Date.now() < deadline) {
  await delay(10000);
  deployment = await renderRequest(deploymentUrl);
}
if (deployment.status !== 'live' || deployment.commit?.id !== GITHUB_SHA) {
  throw new Error(`Render deployment ${deployment.id} ended in state ${deployment.status} without confirming the requested commit.`);
}

const health = await fetch(healthUrl, {redirect: 'error', signal: AbortSignal.timeout(30000)});
if (!health.ok || (await health.json()).ok !== true) {
  throw new Error('The live Render deployment failed its public health check.');
}
console.log(`Render deployment ${deployment.id} is live at commit ${GITHUB_SHA}.`);
