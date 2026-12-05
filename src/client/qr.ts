/**
 * QR code for the testnet holding address — fully local, zero network calls.
 *
 * `qrcode-generator` is a tiny MIT, dependency-free encoder with an ESM default export.
 */
import qrcode from 'qrcode-generator'

/** White-on-black QR as a data URL, encoding exactly `text` (no BSV URI prefix). */
export function addressQrDataUrl (text: string, cellSize = 5, margin = 2): string {
  const qr = qrcode(0, 'M')
  qr.addData(text, 'Byte')
  qr.make()
  return qr.createDataURL(cellSize, margin)
}
