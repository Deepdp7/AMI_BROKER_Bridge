/**
 * Small state files written whole, safely: to "<file>.part" first, then renamed over the old
 * one. A crash or power cut in the middle of a write leaves the previous version, never half a
 * JSON file (which made the engine forget every symbol's download state and fetch it all again).
 */
import fs from 'fs'
import path from 'path'

export function writeFileAtomicSync(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const part = `${file}.part`
  fs.writeFileSync(part, text, 'utf8')
  fs.renameSync(part, file)
}
