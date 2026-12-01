'use client';

import { Slider } from '@heroui/react/slider';
import { useEffect, useId, useState } from 'react';
import { useI18n } from '@/i18n/I18nProvider';
import { reasoningEffortOptions, type ReasoningEffortSetting } from '@/lib/reasoning-effort';

export function ReasoningEffortSlider({ disabled, onChange, value }: {
  disabled?: boolean;
  onChange: (value: ReasoningEffortSetting) => void;
  value: ReasoningEffortSetting;
}) {
  const { t } = useI18n();
  const label = t('思考强度');
  const valueId = useId();
  const hintId = useId();
  const [previewIndex, setPreviewIndex] = useState<number>();
  useEffect(() => setPreviewIndex(undefined), [value]);
  const valueIndex = reasoningEffortOptions.findIndex(option => option.value === value);
  const index = previewIndex ?? Math.max(0, valueIndex);
  const selected = reasoningEffortOptions[index];
  const selectedLabel = t(selected.label).replace(/^.*? · /, '');

  return (
    <Slider
      aria-label={label}
      className="browser-chat-reasoning-slider"
      isDisabled={disabled}
      minValue={0}
      maxValue={reasoningEffortOptions.length - 1}
      step={1}
      value={index}
      onChange={next => setPreviewIndex(Array.isArray(next) ? next[0] : next)}
      onChangeEnd={next => {
        const nextIndex = Array.isArray(next) ? next[0] : next;
        const option = reasoningEffortOptions[nextIndex];
        if (!option || option.value === value) {
          setPreviewIndex(undefined);
          return;
        }
        setPreviewIndex(nextIndex);
        onChange(option.value);
      }}
    >
      <div className="browser-chat-reasoning-slider-heading">
        <span>{label}</span>
        <output aria-live="off" id={valueId}>{selectedLabel}</output>
      </div>
      <Slider.Track className="browser-chat-reasoning-slider-track">
        <Slider.Fill className="browser-chat-reasoning-slider-fill" />
        <div aria-hidden="true" className="browser-chat-reasoning-slider-marks">
          {reasoningEffortOptions.map(option => <span key={option.value} />)}
        </div>
        <Slider.Thumb aria-describedby={`${valueId} ${hintId}`} className="browser-chat-reasoning-slider-thumb" />
      </Slider.Track>
      <p id={hintId}>{t('仅用于当前对话，实际档位以模型支持为准。')}</p>
    </Slider>
  );
}
