import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

import {
  MAX_DIMENSION,
  MIN_QUALITY,
  canvasToBlob,
  clampQuality,
  detectAlpha,
  fitDimensions,
  hasAlphaInPixels,
  nextQuality,
} from '../../src/utils/imageCompressor.js'

describe('fitDimensions', () => {
  it('keeps dimensions within limits unchanged', () => {
    expect(fitDimensions(800, 600)).toEqual({ width: 800, height: 600 })
    expect(fitDimensions(MAX_DIMENSION, MAX_DIMENSION)).toEqual({
      width: MAX_DIMENSION,
      height: MAX_DIMENSION,
    })
  })

  it('caps wide images to maxWidth while keeping aspect ratio', () => {
    expect(fitDimensions(3840, 2160)).toEqual({ width: 1920, height: 1080 })
  })

  it('caps tall images to the dimension limit while keeping aspect ratio', () => {
    expect(fitDimensions(1000, 8000)).toEqual({ width: 240, height: 1920 })
    expect(fitDimensions(1000, 8000, 1280)).toEqual({ width: 160, height: 1280 })
  })

  it('respects an explicit maxHeight distinct from maxWidth', () => {
    expect(fitDimensions(2000, 1500, 1280, 720)).toEqual({ width: 960, height: 720 })
  })

  it('never rounds non-empty dimensions down to zero', () => {
    expect(fitDimensions(1, 10000)).toEqual({ width: 1, height: 1920 })
    expect(fitDimensions(10000, 1)).toEqual({ width: 1920, height: 1 })
  })
})

describe('quality stepping', () => {
  it('reaches MIN_QUALITY in exact steps from 0.8 without dropping below 0.4', () => {
    const steps = []
    let q = clampQuality(0.8)
    steps.push(q)
    while (q > MIN_QUALITY) {
      q = nextQuality(q)
      steps.push(q)
    }
    expect(steps).toEqual([0.8, 0.7, 0.6, 0.5, 0.4])
    expect(nextQuality(MIN_QUALITY)).toBe(MIN_QUALITY)
  })

  it('stops at MIN_QUALITY from 0.5 and 0.85', () => {
    expect(nextQuality(0.5)).toBe(0.4)
    expect(nextQuality(0.45)).toBe(0.4)
    expect(clampQuality(0.2)).toBe(0.4)
    expect(clampQuality(1.5)).toBe(1)
  })
})

describe('canvasToBlob', () => {
  it('resolves when toBlob returns a blob', async () => {
    const fakeBlob = { size: 123 }
    const fakeCanvas = {
      toBlob: (cb) => cb(fakeBlob),
    }
    await expect(canvasToBlob(fakeCanvas, 'image/jpeg', 0.8)).resolves.toBe(fakeBlob)
  })

  it('rejects with a clear error when toBlob yields null', async () => {
    const fakeCanvas = {
      toBlob: (cb) => cb(null),
    }
    await expect(canvasToBlob(fakeCanvas, 'image/jpeg', 0.8)).rejects.toThrow(
      'Failed to encode image as image/jpeg',
    )
  })
})

function findFilesNamed(dir, pattern) {
  const matches = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      matches.push(...findFilesNamed(fullPath, pattern))
    } else if (pattern.test(entry.name)) {
      matches.push(fullPath)
    }
  }
  return matches
}

describe('single image compressor source of truth', () => {
  it('does not keep a duplicate imageCompressor module under src/', () => {
    const appSrcDir = fileURLToPath(new URL('../../../../src', import.meta.url))
    expect(findFilesNamed(appSrcDir, /^imageCompressor\./)).toEqual([])
  })
})

function createOpaqueRgbaBuffer(width, height) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 120
    data[i + 1] = 180
    data[i + 2] = 200
    data[i + 3] = 255
  }
  return data
}

function setPixelAlpha(data, width, x, y, alpha) {
  data[(y * width + x) * 4 + 3] = alpha
}

function fillRectAlpha(data, width, startX, startY, rectW, rectH, alpha) {
  for (let y = startY; y < startY + rectH; y++) {
    for (let x = startX; x < startX + rectW; x++) {
      setPixelAlpha(data, width, x, y, alpha)
    }
  }
}

describe('hasAlphaInPixels', () => {
  it('returns false when every alpha byte is 255 (fully opaque)', () => {
    const data = createOpaqueRgbaBuffer(16, 16)
    expect(hasAlphaInPixels(data)).toBe(false)
  })

  it('returns true when a corner pixel has alpha 0', () => {
    const data = createOpaqueRgbaBuffer(16, 16)
    setPixelAlpha(data, 16, 0, 0, 0)
    expect(hasAlphaInPixels(data)).toBe(true)
  })

  it('detects an 8x8 transparent interior square at (16, 16) while sampled coordinates stay opaque', () => {
    const width = 64
    const height = 64
    const data = createOpaqueRgbaBuffer(width, height)
    fillRectAlpha(data, width, 16, 16, 8, 8, 0)

    const sampledCoords = [
      [0, 0],
      [width - 1, 0],
      [0, height - 1],
      [width - 1, height - 1],
      [Math.floor(width / 2), Math.floor(height / 2)],
    ]
    for (const [x, y] of sampledCoords) {
      expect(data[(y * width + x) * 4 + 3]).toBe(255)
    }
    for (let x = 0; x < width; x += 4) {
      expect(data[x * 4 + 3]).toBe(255)
    }

    expect(hasAlphaInPixels(data)).toBe(true)
  })

  it('detects a transparent top-row pixel skipped by every-4th-pixel sampling at (1, 0)', () => {
    const data = createOpaqueRgbaBuffer(32, 32)
    setPixelAlpha(data, 32, 1, 0, 0)
    expect(hasAlphaInPixels(data)).toBe(true)
  })

  it.each([254, 128, 1])('detects partially transparent interior pixel with alpha %i', (alpha) => {
    const data = createOpaqueRgbaBuffer(64, 64)
    setPixelAlpha(data, 64, 21, 37, alpha)
    expect(hasAlphaInPixels(data)).toBe(true)
  })

  it('detects transparency across multiple transparent and partially transparent regions', () => {
    const data = createOpaqueRgbaBuffer(64, 64)
    fillRectAlpha(data, 64, 10, 10, 4, 4, 128)
    fillRectAlpha(data, 64, 42, 42, 6, 6, 0)
    expect(hasAlphaInPixels(data)).toBe(true)
  })

  it('scans up to the last pixel of a 1920x1920 buffer', () => {
    const size = MAX_DIMENSION
    const data = createOpaqueRgbaBuffer(size, size)
    expect(hasAlphaInPixels(data)).toBe(false)

    setPixelAlpha(data, size, size - 1, size - 1, 254)
    expect(hasAlphaInPixels(data)).toBe(true)
  })
})

describe('detectAlpha', () => {
  it('requests the entire canvas in a single getImageData(0, 0, w, h) call', () => {
    const data = createOpaqueRgbaBuffer(64, 64)
    fillRectAlpha(data, 64, 16, 16, 8, 8, 0)
    const getImageData = vi.fn(() => ({ data }))

    const result = detectAlpha({ getImageData }, 64, 64)

    expect(result).toBe(true)
    expect(getImageData).toHaveBeenCalledTimes(1)
    expect(getImageData).toHaveBeenCalledWith(0, 0, 64, 64)
  })

  it('returns false when full canvas readback contains only opaque pixels', () => {
    const data = createOpaqueRgbaBuffer(32, 32)
    const getImageData = vi.fn(() => ({ data }))

    const result = detectAlpha({ getImageData }, 32, 32)

    expect(result).toBe(false)
    expect(getImageData).toHaveBeenCalledTimes(1)
    expect(getImageData).toHaveBeenCalledWith(0, 0, 32, 32)
  })

  it('falls back conservatively to true (PNG) when pixel extraction throws', () => {
    const getImageData = vi.fn(() => {
      throw new Error('SecurityError: tainted canvas')
    })

    expect(() => detectAlpha({ getImageData }, 64, 64)).not.toThrow()
    expect(detectAlpha({ getImageData }, 64, 64)).toBe(true)
  })
})
