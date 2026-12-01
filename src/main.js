'use strict';
/**
 * Entry point. One executable, several roles:
 *   (no role)      supervisor - started by Windows, keeps the agent alive
 *   --role=agent   HTTP API + per-printer queues
 *   --role=render  HTML renderer worker
 *   --role=spool   Windows printer worker
 *   --role=updater signed automatic update (run by the SYSTEM updater task)
 */
const { argValue } = require('./env');

const role = argValue('role', 'supervisor');

switch (role) {
  case 'supervisor':
    require('./supervisor').run();
    break;
  case 'agent':
    require('./agent').run();
    break;
  case 'render':
    require('./render/worker').run();
    break;
  case 'spool':
    require('./spool/worker').run();
    break;
  case 'updater':
    require('./updater').run();
    break;
  default:
    process.stderr.write(`unknown role ${role}\n`);
    process.exit(2);
}
