// The platform adapter: how the service starts at login. macOS (launchd) now; Linux (systemd) the same shape.
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, platform } from 'node:os';

export function serviceFile({ node = process.execPath, bin, config, home = homedir(), os = platform() }) {
  if (os === 'darwin') {
    const path = join(home, 'Library/LaunchAgents/dev.outcome-factory.plist');
    const body = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>dev.outcome-factory</string>
<key>ProgramArguments</key><array><string>${node}</string><string>${bin}</string><string>serve</string><string>--config</string><string>${config}</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>StandardOutPath</key><string>${join(home, '.outcome-factory/serve.log')}</string>
<key>StandardErrorPath</key><string>${join(home, '.outcome-factory/serve.log')}</string>
</dict></plist>
`;
    return { path, body, start: ['launchctl', 'load', '-w', path] };
  }
  if (os === 'linux') {
    const path = join(home, '.config/systemd/user/outcome-factory.service');
    const body = `[Unit]\nDescription=Outcome Factory\n[Service]\nExecStart=${node} ${bin} serve --config ${config}\nRestart=always\n[Install]\nWantedBy=default.target\n`;
    return { path, body, start: ['systemctl', '--user', 'enable', '--now', 'outcome-factory'] };
  }
  throw new Error(`no platform adapter for ${os} yet`);
}

export function writeService(opts) {
  const f = serviceFile(opts);
  mkdirSync(join(f.path, '..'), { recursive: true });
  writeFileSync(f.path, f.body);
  return f;
}
