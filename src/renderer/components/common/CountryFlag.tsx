import React from 'react';
import {
  HK,
  TW,
  MO,
  CN,
  JP,
  SG,
  US,
  KR,
  GB,
  DE,
  FR,
  NL,
  CA,
  AU,
  RU,
  IN,
  TR,
  BR,
  AR,
  VN,
  TH,
  MY,
  PH,
  ID,
  IT,
  ES,
  SE,
  CH,
  FI,
  PL,
  UA,
  AE,
  ZA,
  NZ,
  MX,
} from 'country-flag-icons/react/3x2';
import { Globe } from 'lucide-react';

interface CountryFlagProps {
  countryCode?: string;
  className?: string;
  title?: string;
}

type FlagIconComponent = React.ComponentType<{ className?: string; title?: string }>;

const COMMON_FLAGS: Record<string, FlagIconComponent> = {
  HK,
  TW,
  MO,
  CN,
  JP,
  SG,
  US,
  KR,
  GB,
  DE,
  FR,
  NL,
  CA,
  AU,
  RU,
  IN,
  TR,
  BR,
  AR,
  VN,
  TH,
  MY,
  PH,
  ID,
  IT,
  ES,
  SE,
  CH,
  FI,
  PL,
  UA,
  AE,
  ZA,
  NZ,
  MX,
};

export const CountryFlag: React.FC<CountryFlagProps> = React.memo(
  ({ countryCode, className = 'w-4 h-[11px] block object-cover', title }) => {
    const code = (countryCode || '').trim().toUpperCase();

    // 别名修正 (例如 UK -> GB)
    const normalizedCode = code === 'UK' ? 'GB' : code;

    const FlagComponent = COMMON_FLAGS[normalizedCode];

    if (FlagComponent) {
      return (
        <span
          className="inline-flex items-center justify-center shrink-0 overflow-hidden rounded-[2px] border border-black/10 dark:border-white/15 shadow-[0_0_1px_rgba(0,0,0,0.25)]"
          title={title || code}
        >
          <FlagComponent className={className} />
        </span>
      );
    }

    // 兜底：未匹配到常见地区或 GLOBAL/AUTO 时展示全球/地球图标
    return (
      <span
        className="inline-flex items-center justify-center shrink-0 text-slate-400 dark:text-slate-500"
        title={title || code || 'GLOBAL'}
      >
        <Globe className="w-3.5 h-3.5" />
      </span>
    );
  }
);

CountryFlag.displayName = 'CountryFlag';
