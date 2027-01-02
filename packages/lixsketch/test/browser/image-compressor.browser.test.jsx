import { describe, expect, it } from 'vitest'

import { compressImage } from '../../src/utils/imageCompressor.js'

function createCanvas(width, height) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('2D canvas context unavailable')
  return { canvas, ctx }
}

function getPixelAlpha(imageData, width, x, y) {
  return imageData.data[(y * width + x) * 4 + 3]
}

async function decodeBlobToImageData(blob, expectedWidth, expectedHeight) {
  const bitmap = await createImageBitmap(blob)
  try {
    expect(bitmap.width).toBe(expectedWidth)
    expect(bitmap.height).toBe(expectedHeight)
    const { canvas, ctx } = createCanvas(bitmap.width, bitmap.height)
    ctx.drawImage(bitmap, 0, 0)
    return ctx.getImageData(0, 0, bitmap.width, bitmap.height)
  } finally {
    bitmap.close()
  }
}

describe('compressImage alpha preservation (Issue #562)', () => {
  it('preserves an 8x8 fully transparent interior square in an otherwise opaque 64x64 PNG', async () => {
    const width = 64
    const height = 64
    const { canvas, ctx } = createCanvas(width, height)

    ctx.fillStyle = '#2266aa'
    ctx.fillRect(0, 0, width, height)
    ctx.clearRect(16, 16, 8, 8)

    const sourceImageData = ctx.getImageData(0, 0, width, height)
    const sampledPoints = [
      [0, 0],
      [width - 1, 0],
      [0, height - 1],
      [width - 1, height - 1],
      [Math.floor(width / 2), Math.floor(height / 2)],
    ]
    for (const [x, y] of sampledPoints) {
      expect(getPixelAlpha(sourceImageData, width, x, y)).toBe(255)
    }
    for (let x = 0; x < width; x += 4) {
      expect(getPixelAlpha(sourceImageData, width, x, 0)).toBe(255)
    }

    const sourceDataUrl = canvas.toDataURL('image/png')
    const compressed = await compressImage(sourceDataUrl)

    expect(compressed.blob.type).toBe('image/png')
    expect(compressed.dataUrl.startsWith('data:image/png')).toBe(true)
    expect(compressed.width).toBe(width)
    expect(compressed.height).toBe(height)

    const decoded = await decodeBlobToImageData(compressed.blob, width, height)
    for (let y = 16; y < 24; y++) {
      for (let x = 16; x < 24; x++) {
        expect(getPixelAlpha(decoded, width, x, y)).toBe(0)
      }
    }
    expect(getPixelAlpha(decoded, width, 0, 0)).toBe(255)
    expect(getPixelAlpha(decoded, width, 32, 32)).toBe(255)
    expect(getPixelAlpha(decoded, width, 63, 63)).toBe(255)
  })

  it('preserves partially transparent interior pixels (~50% alpha) as PNG', async () => {
    const width = 64
    const height = 64
    const { canvas, ctx } = createCanvas(width, height)

    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, width, height)
    ctx.clearRect(16, 16, 8, 8)
    ctx.fillStyle = 'rgba(255, 0, 0, 0.5)'
    ctx.fillRect(16, 16, 8, 8)

    const sourceDataUrl = canvas.toDataURL('image/png')
    const compressed = await compressImage(sourceDataUrl)

    expect(compressed.blob.type).toBe('image/png')
    expect(compressed.dataUrl.startsWith('data:image/png')).toBe(true)
    expect(compressed.width).toBe(width)
    expect(compressed.height).toBe(height)

    const decoded = await decodeBlobToImageData(compressed.blob, width, height)
    const interiorAlpha = getPixelAlpha(decoded, width, 20, 20)
    expect(interiorAlpha).toBeGreaterThan(0)
    expect(interiorAlpha).toBeLessThan(255)
    expect(getPixelAlpha(decoded, width, 0, 0)).toBe(255)
  })

  it('continues encoding fully opaque PNGs as JPEG', async () => {
    const width = 64
    const height = 64
    const { canvas, ctx } = createCanvas(width, height)

    ctx.fillStyle = '#2266aa'
    ctx.fillRect(0, 0, width, height)

    const sourceDataUrl = canvas.toDataURL('image/png')
    const compressed = await compressImage(sourceDataUrl)

    expect(compressed.blob.type).toBe('image/jpeg')
    expect(compressed.dataUrl.startsWith('data:image/jpeg')).toBe(true)
    expect(compressed.width).toBe(width)
    expect(compressed.height).toBe(height)

    const decoded = await decodeBlobToImageData(compressed.blob, width, height)
    expect(getPixelAlpha(decoded, width, 0, 0)).toBe(255)
    expect(getPixelAlpha(decoded, width, 32, 32)).toBe(255)
  })
})
