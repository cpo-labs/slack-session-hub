/**
 * world.js - the made-up Slack workspace of the demo: Ada at Example GmbH, whose laptop was closed overnight.
 *
 * Contract: demoWorld(nowSec) -> { world, me, offlineSince } (world: see test/helpers/fake-slack.js).
 */

const { fakeClock, createFakeSlack } = require('../test/helpers/fake-slack');

const HOUR = 3600;
const ADA = 'U0ADA00001';
const BRUNO = 'U0BRUNO001';
const CLEO = 'U0CLEO0001';
const DANA = 'U0DANA0001';
const LAUNCH = 'C0LAUNCH01';
const SUPPORT = 'C0SUPPORT1';

function demoWorld(nowSec) {
  const users = [
    [ADA, 'ada', 'Ada Lind'], [BRUNO, 'bruno', 'Bruno Weiss'], [CLEO, 'cleo', 'Cleo Marsh'], [DANA, 'dana', 'Dana Ortiz'],
  ].map(([id, name, realName]) => ({ id, name, real_name: realName, team_id: 'T0EXAMPLE', is_bot: false }));
  const everybody = users.map((u) => u.id);
  const conversations = [
    { id: LAUNCH, type: 'channel', name: 'launch', purpose: 'Launch of the new shop', members: everybody },
    { id: SUPPORT, type: 'channel', name: 'support', purpose: 'Customer questions', members: everybody },
    { id: 'D0BRUNO001', type: 'im', name: '', members: [ADA, BRUNO] },
    { id: 'D0DANA0001', type: 'im', name: '', members: [ADA, DANA] },
  ];
  const at = (hoursAgo, n) => `${Math.floor(nowSec - hoursAgo * HOUR)}.${String(n).padStart(6, '0')}`;
  const banner = at(13.5, 2);
  const messages = [
    { channel: LAUNCH, ts: at(15, 1), user: CLEO, text: 'Staging is up, please click around.' },
    { channel: LAUNCH, ts: banner, user: BRUNO, text: `<@${ADA}> which banner do we take for the launch?` },
    { channel: LAUNCH, ts: at(13.2, 3), user: CLEO, text: 'I would go with the blue one.', thread_ts: banner },
    { channel: 'D0BRUNO001', ts: at(12.6, 4), user: BRUNO, text: 'Can you approve the invoice for the hosting today?' },
    { channel: SUPPORT, ts: at(11.9, 5), user: DANA, text: 'Lunch order for tomorrow is open.' },
    { channel: SUPPORT, ts: at(11.1, 6), user: DANA, text: `<@${ADA}> a customer asks for the invoice of March, who has it?` },
    { channel: 'D0DANA0001', ts: at(9.4, 7), user: DANA, text: 'Meeting moved to 10:30.' },
  ];
  const clock = fakeClock(nowSec);
  return { world: createFakeSlack({ clock, me: ADA, conversations, messages, users }), clock, me: ADA, offlineSince: nowSec - 14 * HOUR };
}

module.exports = { demoWorld, LAUNCH };
