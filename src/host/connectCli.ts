import { readConnectLink } from '../main/connect/link'
import { connectQr } from '../shared/connectQr'

/** Two rows per character, with a four-module quiet zone. Keep the modules dark even in a dark terminal. */
export function terminalConnectLink(link: string, color: boolean): string {
  const { relayAddress } = readConnectLink(link)
  const rows = connectQr(link)
  const lines: string[] = []
  for (let y = -4; y < rows.length + 4; y += 2) {
    let line = '    '
    for (let x = 0; x < rows.length; x++) {
      const top = rows[y]?.[x] ?? 0, bottom = rows[y + 1]?.[x] ?? 0
      line += ' ▀▄█'[top + 2 * bottom]
    }
    line += '    '
    lines.push(color ? '\x1b[30;107m' + line + '\x1b[0m' : line)
  }
  return [
    'Reach this computer from anywhere: on (' + new URL(relayAddress).host + ')', '',
    ...lines, '',
    'Scan it with Sotto on your iPhone. Tap Add computer, then Scan code.',
    'Or open this link on the iPhone:', link, '',
    'Works once, for five minutes. Showing a new link cancels this one.',
    'A phone paired here can read and reply. To let it answer, run sotto-host --data /path/to/sotto-data --allow-answers <client ID>.', '',
  ].join('\n')
}
