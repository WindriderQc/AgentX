'use strict';
// Run with Playwright available on NODE_PATH. Only an ephemeral loopback
// server and synthetic records are used. No database or model is contacted.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const app = express();
const root = path.resolve(__dirname, '../..');
app.use(express.json());
require('../../../shared/localStyleVendorAssets').registerLocalStyleVendorAssets(app, path.join(root, 'node_modules'));
app.use(express.static(path.join(root, 'public')));
app.use('/assets/data-toolbox', express.static(path.join(root, 'surfaces/data-toolbox/public')));
const devices = Array.from({ length: 61 }, (_, i) => ({
  _id: (i + 1).toString(16).padStart(24,'0'), hostname: i ? 'terminal-' + i : 'Imprimante',
  ip: '192.0.2.' + (i + 1), mac: '02:00:00:00:00:' + i.toString(16).padStart(2,'0'),
  notes: 'private note', scanSource: i < 54 ? 'source-a' : 'source-b',
  lastSeen: new Date(Date.now() - i * 360000).toISOString(),
  observation: { state: i < 32 ? 'online' : i < 35 ? 'recent' : 'historical' }
}));
const network = '/api/data-toolbox/network';
app.get(network + '/devices', (_,res) => res.json({data:{devices}}));
app.get(network + '/agents', (_,res) => res.json({data:{
  coverage:{active:1,expected:1,covered:1,retired:1,status:'complete'},
  scanners:[{ scannerId:'source-a',state:'covered',active:true,lastScanAt:devices[0].lastSeen },
    {scannerId:'source-b',state:'retired',retiredAt:devices[0].lastSeen}]
}}));
app.get([network + '/changes',network + '/devices/:id/history'], (req,res) => res.json({ data: {
  events:[{deviceId:devices[0]._id,type:req.query.before ? 'network.device_returned' : 'network.device_ip_changed',
    at:devices[0].lastSeen,ip:devices[0].ip,previousIp:'192.0.2.99'}],next:req.query.before ? null : 'cursor'
}}));
const calls = [];
const alerts = { find(){return this;},sort(){return this;},limit(){return this;},lean:async()=>[] };
const env = { AGENTX_NETWORK_READER:'observer', AGENTX_NETWORK_READ_TOKEN:'scoped',
  AGENTX_TEAM_HERMES_JSON:JSON.stringify({observer:{names:['Observer'],expertise:'inventory',
    profile:'observer',access:'read',token:'stub',url:'http://reader.fixture'}}) };
require('../../surfaces/data-toolbox/network-genius').register({ app,express,env,alerts,
  operate:async input => {
    calls.push(input);
    return {member:'observer',runtime:'hermes',access:'read',requestId:input.requestId,runId:'stub',
      state:input.action === 'request' ? 'running' : 'completed',answer:'Réponse <b>sans HTML</b>'};
  }
});
async function run(server) {
  const browser = await chromium.launch({ channel: process.env.GENIUS_BROWSER_CHANNEL });
  try {
    for (const width of [1440,390]) {
      const page = await browser.newPage({viewport:{width,height:900}});
      const errors = [];
      page.setDefaultTimeout(6500);
      page.on('pageerror',e=>errors.push(e.message));
      await page.goto('http://127.0.0.1:' + server.address().port + '/network-genius');
      await page.waitForSelector('#map .point');
      await page.waitForSelector('#messages button');
      assert.equal(await page.locator('#map .point').count(),54);
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      if (process.env.GENIUS_REPORT_DIR) await page.screenshot({
        path:path.join(process.env.GENIUS_REPORT_DIR,'network-'+width+'.png')});
      await page.locator('#collectors summary').click();
      await page.locator('[data-source="1"]').click();
      assert.equal(await page.locator('#map .point').count(),7);
      await page.locator('#search').fill('Imprimante');
      await page.locator('#results button[data-id]').click();
      await page.locator('#events .next').click();
      await page.getByText('Retour', {exact:true}).waitFor();
      await page.locator('#ask-device').click();
      await page.locator('#question').fill('Dernière observation ?');
      await page.locator('#send').click();
      await page.getByText('Réponse <b>sans HTML</b>',{exact:true}).waitFor();
      assert.equal(await page.locator('#messages b').count(),0);
      assert.ok(calls.at(-2).question.includes(devices[0]._id));
      assert.ok(!calls.at(-2).question.includes('private note'));
      assert.equal(calls.at(-1).requestId,calls.at(-2).requestId);
      await page.locator('[data-tab="activity"]').click();
      await page.locator('#results .next').click();
      await page.getByText(/Retour · Imprimante/).waitFor();
      await page.locator('[data-tab="alerts"]').click();
      await page.getByText(/Aucune alerte réseau/).waitFor();
      assert.deepEqual(errors,[]);
      await page.close();
      console.log('Network Genius journey passed at',width);
    }
  } finally { await browser.close(); }
}
const server = app.listen(0,'127.0.0.1',()=>run(server).catch(e=>{ console.error(e);process.exitCode=1; }).finally(()=>server.close()));
