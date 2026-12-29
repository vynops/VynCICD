'use client'

import { useState } from 'react'
import type { PipelineStage } from '@/lib/data-store'

const INPUT = 'w-full bg-slate-800 border border-slate-700 rounded-lg px-2 py-1 text-xs text-white font-mono placeholder-slate-600 focus:outline-none focus:border-emerald-500'

/** Supply-chain options of a build stage: SBOM, cosign signature, SLSA provenance and the built images. */
export default function SupplyChainStageFields({ stage, onChange }: { stage: PipelineStage; onChange: (patch: Partial<PipelineStage>) => void }) {
  const [imagesText, setImagesText] = useState((stage.images ?? []).join(', '))
  const enabled = !!(stage.sbom || stage.sign || stage.provenance)
  return (
    <div className="space-y-1.5 rounded-lg border border-slate-800 px-2 py-1.5">
      <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-400">
        <span className="text-slate-500">Supply chain:</span>
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={!!stage.sbom} onChange={e => onChange({ sbom: e.target.checked ? true : undefined })} />
          SBOM
        </label>
        {stage.sbom && (
          <select
            className="bg-slate-800 border border-slate-700 rounded px-1 py-0.5 text-[11px] text-slate-300"
            value={stage.sbom === 'cyclonedx' ? 'cyclonedx' : 'spdx'}
            onChange={e => onChange({ sbom: e.target.value === 'cyclonedx' ? 'cyclonedx' : true })}
          >
            <option value="spdx">SPDX</option>
            <option value="cyclonedx">CycloneDX</option>
          </select>
        )}
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={stage.sign === true} onChange={e => onChange({ sign: e.target.checked || undefined })} />
          Sign (cosign)
        </label>
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={stage.provenance === true} onChange={e => onChange({ provenance: e.target.checked || undefined })} />
          SLSA provenance
        </label>
      </div>
      {enabled && (
        <input
          className={INPUT}
          placeholder="built images, comma-separated (default ${IMAGE}; or write refs to $VYNCICD_IMAGE_REFS_FILE)"
          value={imagesText}
          onChange={e => {
            setImagesText(e.target.value)
            const list = e.target.value.split(',').map(v => v.trim()).filter(Boolean)
            onChange({ images: list.length ? list : undefined })
          }}
        />
      )}
      {(stage.sign || stage.provenance) && (
        <p className="text-[10px] text-slate-500">Needs vault variables COSIGN_KEY (and COSIGN_PASSWORD) — released only to this stage, never to the build command.</p>
      )}
    </div>
  )
}
