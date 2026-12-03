import { useState } from 'react';
import { CheckCircle2, CircleAlert, Eye, EyeOff, KeyRound, RotateCcw, Settings, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';

const SETTINGS_STORAGE = 'pplan-ai-settings-v1';
const LEGACY_OPENAI_STORAGE = 'pplan-openai-api-key';

type AiProvider = 'openai' | 'gemini' | 'anthropic';
type AiEffort = 'low' | 'medium' | 'high' | 'xhigh';

type StoredAiSettings = {
  provider: AiProvider;
  keys: Partial<Record<AiProvider, string>>;
  models: Partial<Record<AiProvider, string>>;
  effort: AiEffort;
};

type VerifyResult = {
  ok: boolean;
  provider: AiProvider;
  model: string;
  effort: AiEffort;
  source: 'custom' | 'server' | 'none';
  message: string;
};

const PROVIDERS: Array<{
  id: AiProvider;
  name: string;
  shortName: string;
  placeholder: string;
  defaultModel: string;
  presets: Array<{ id: string; label: string; desc: string }>;
}> = [
  {
    id: 'openai',
    name: 'OpenAI',
    shortName: 'OpenAI',
    placeholder: 'sk-proj-... 또는 sk-...',
    defaultModel: 'gpt-6-luna',
    presets: [
      { id: 'gpt-6-luna', label: 'GPT-6 Luna', desc: '기본 · 균형' },
      { id: 'gpt-6-sol', label: 'GPT-6 Sol', desc: '상위 추론' },
      { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', desc: '최신 고성능' },
      { id: 'gpt-6-astra', label: 'GPT-6 Astra', desc: '플래그십' },
    ],
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    shortName: 'Gemini',
    placeholder: 'AIzaSy...',
    defaultModel: 'gemini-4-hydrogen',
    presets: [
      { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', desc: '기본 · 최신 고속' },
      { id: 'gemini-4-neon', label: 'Gemini 4 Neon', desc: '최신 고성능' },
      { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', desc: '초저지연' },
    ],
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude',
    shortName: 'Anthropic',
    placeholder: 'sk-ant-api03-...',
    defaultModel: 'claude-haiku-5-5',
    presets: [
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', desc: '기본 · 고속' },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', desc: '균형·고품질' },
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', desc: '플래그십' },
    ],
  },
];

const EFFORTS: Array<{ id: AiEffort; label: string; desc: string }> = [
  { id: 'low', label: 'Low', desc: '가장 빠름' },
  { id: 'medium', label: 'Medium', desc: '균형 (기본)' },
  { id: 'high', label: 'High', desc: '깊은 추론' },
  { id: 'xhigh', label: 'XHigh', desc: '최대 추론' },
];

const DEFAULT_SETTINGS: StoredAiSettings = {
  provider: 'openai',
  keys: {},
  models: {
    openai: 'gpt-6-luna',
    gemini: 'gemini-4-hydrogen',
    anthropic: 'claude-haiku-5-5',
  },
  effort: 'medium',
};

function readSettings(): StoredAiSettings {
  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE);
    if (raw) {
      const p = JSON.parse(raw) as Partial<StoredAiSettings>;
      const provider: AiProvider =
        p.provider === 'gemini' || p.provider === 'anthropic' ? p.provider : 'openai';
      const effort: AiEffort =
        p.effort === 'low' || p.effort === 'high' || p.effort === 'xhigh' ? p.effort : 'medium';
      return {
        provider,
        keys: { ...(p.keys ?? {}) },
        models: { ...DEFAULT_SETTINGS.models, ...(p.models ?? {}) },
        effort,
      };
    }
    const legacy = window.localStorage.getItem(LEGACY_OPENAI_STORAGE)?.trim();
    if (legacy) {
      return {
        ...DEFAULT_SETTINGS,
        keys: { openai: legacy },
      };
    }
  } catch {
    // ignore storage errors
  }
  return { ...DEFAULT_SETTINGS, keys: {}, models: { ...DEFAULT_SETTINGS.models } };
}

function persistSettings(next: StoredAiSettings) {
  try {
    window.localStorage.setItem(SETTINGS_STORAGE, JSON.stringify(next));
    window.localStorage.removeItem(LEGACY_OPENAI_STORAGE);
  } catch {
    // ignore storage errors
  }
}

function maskKey(key: string): string {
  if (!key) return '';
  if (key.length <= 10) return '••••••';
  return `${key.slice(0, 6)}••••${key.slice(-4)}`;
}

async function verifySettingsRequest(params: {
  provider: AiProvider;
  apiKey?: string;
  model: string;
  effort: AiEffort;
}): Promise<VerifyResult> {
  const headers: Record<string, string> = {
    'x-ai-provider': params.provider,
    'x-ai-model': params.model,
    'x-ai-effort': params.effort,
  };
  const key = params.apiKey?.trim();
  if (key) headers['x-ai-api-key'] = key;
  const r = await fetch('/api/travel/ai-key/verify', { method: 'POST', headers });
  if (!r.ok) {
    return {
      ok: false,
      provider: params.provider,
      model: params.model,
      effort: params.effort,
      source: key ? 'custom' : 'server',
      message: `서버 확인 실패 (HTTP ${r.status})`,
    };
  }
  return (await r.json()) as VerifyResult;
}

export function ApiKeyFloat() {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'basic' | 'advanced'>('basic');
  const [settings, setSettings] = useState<StoredAiSettings>(() => readSettings());
  const [draftKey, setDraftKey] = useState<string>(() => readSettings().keys[readSettings().provider] ?? '');
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<VerifyResult | null>(null);

  const activeMeta = PROVIDERS.find((p) => p.id === settings.provider) ?? PROVIDERS[0];
  const savedKey = settings.keys[settings.provider]?.trim() ?? '';
  const activeModel = settings.models[settings.provider]?.trim() || activeMeta.defaultModel;

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) {
      const latest = readSettings();
      setSettings(latest);
      setDraftKey(latest.keys[latest.provider] ?? '');
      setShowKey(false);
    }
  };

  const selectProvider = (provider: AiProvider) => {
    const next: StoredAiSettings = { ...settings, provider };
    setSettings(next);
    persistSettings(next);
    setDraftKey(next.keys[provider] ?? '');
    setShowKey(false);
    setStatus(null);
  };

  const updateModel = (model: string) => {
    const next: StoredAiSettings = {
      ...settings,
      models: { ...settings.models, [settings.provider]: model },
    };
    setSettings(next);
    persistSettings(next);
  };

  const updateEffort = (effort: AiEffort) => {
    const next: StoredAiSettings = { ...settings, effort };
    setSettings(next);
    persistSettings(next);
  };

  const handleVerify = async () => {
    setBusy(true);
    try {
      const res = await verifySettingsRequest({
        provider: settings.provider,
        apiKey: draftKey.trim() || undefined,
        model: activeModel,
        effort: settings.effort,
      });
      setStatus(res);
    } catch {
      setStatus({
        ok: false,
        provider: settings.provider,
        model: activeModel,
        effort: settings.effort,
        source: 'none',
        message: '서버에 연결하지 못했어요.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSave = async () => {
    const trimmed = draftKey.trim();
    const nextKeys = { ...settings.keys };
    if (trimmed) nextKeys[settings.provider] = trimmed;
    else delete nextKeys[settings.provider];

    const nextModel = activeModel.trim() || activeMeta.defaultModel;
    const next: StoredAiSettings = {
      ...settings,
      keys: nextKeys,
      models: { ...settings.models, [settings.provider]: nextModel },
    };
    setSettings(next);
    persistSettings(next);

    setBusy(true);
    try {
      const res = await verifySettingsRequest({
        provider: next.provider,
        apiKey: trimmed || undefined,
        model: nextModel,
        effort: next.effort,
      });
      setStatus(res);
    } catch {
      setStatus({
        ok: false,
        provider: next.provider,
        model: nextModel,
        effort: next.effort,
        source: trimmed ? 'custom' : 'server',
        message: '연결 확인에 실패했어요.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleResetProviderKey = () => {
    const nextKeys = { ...settings.keys };
    delete nextKeys[settings.provider];
    const next: StoredAiSettings = { ...settings, keys: nextKeys };
    setSettings(next);
    persistSettings(next);
    setDraftKey('');
    setStatus(null);
    setBusy(true);
    void verifySettingsRequest({
      provider: next.provider,
      model: activeModel,
      effort: next.effort,
    })
      .then((res) => setStatus(res))
      .catch(() => setStatus(null))
      .finally(() => setBusy(false));
  };

  const dotClass = status
    ? status.ok
      ? 'bg-emerald-500'
      : 'bg-destructive'
    : savedKey
      ? 'bg-emerald-500'
      : 'bg-primary';

  return (
    <>
      <button
        type="button"
        onClick={() => handleOpenChange(true)}
        data-testid="button-settings-float"
        aria-label="AI 설정"
        className="fixed bottom-5 left-5 z-40 inline-flex items-center gap-2 rounded-full border border-white/25 bg-white/95 backdrop-blur px-3.5 h-11 text-xs font-bold text-foreground shadow-[0_8px_24px_rgba(12,20,42,0.28)] hover:border-primary hover:text-primary active:scale-95 transition-all"
      >
        <span className="relative inline-flex">
          <Settings className="w-4 h-4 text-primary" />
          <span className={`absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full ring-2 ring-white ${dotClass}`} />
        </span>
        <span>설정</span>
      </button>

      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent className="sm:max-w-[480px]">
          <DialogHeader className="text-left space-y-1">
            <DialogTitle className="text-base font-bold flex items-center gap-2">
              <Settings className="w-4 h-4 text-primary" />
              AI 설정
            </DialogTitle>
            <DialogDescription className="text-xs leading-relaxed">
              OpenAI · Google Gemini · Anthropic Claude 중 원하는 모델과 API 키를 재배포 없이 바로 전환해 쓸 수 있어요.
            </DialogDescription>
          </DialogHeader>

          <div className="grid grid-cols-2 rounded-lg bg-[hsl(218_35%_94%)] p-1 text-xs font-bold" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'basic'}
              onClick={() => setTab('basic')}
              data-testid="tab-settings-basic"
              className={`rounded-md py-2 inline-flex items-center justify-center gap-1.5 transition-colors ${
                tab === 'basic' ? 'bg-white text-primary shadow-sm' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <KeyRound className="w-3.5 h-3.5" />기본 (API 키)
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'advanced'}
              onClick={() => setTab('advanced')}
              data-testid="tab-settings-advanced"
              className={`rounded-md py-2 inline-flex items-center justify-center gap-1.5 transition-colors ${
                tab === 'advanced' ? 'bg-white text-primary shadow-sm' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />고급 (모델 · Effort)
            </button>
          </div>

          <div className="space-y-4 text-xs">
            {/* Provider selector shown in both tabs so user always knows which provider they're configuring */}
            <div className="space-y-1.5">
              <span className="font-bold text-foreground">AI 제공자</span>
              <div className="grid grid-cols-3 gap-1.5" role="group" aria-label="AI 제공자 선택">
                {PROVIDERS.map((p) => {
                  const active = settings.provider === p.id;
                  const hasCustom = Boolean(settings.keys[p.id]?.trim());
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => selectProvider(p.id)}
                      data-testid={`button-provider-${p.id}`}
                      aria-pressed={active}
                      className={`rounded-lg border px-2.5 py-2 text-left transition-colors ${
                        active
                          ? 'border-primary bg-[hsl(218_85%_96%)] text-primary'
                          : 'border-[hsl(218_30%_86%)] bg-white text-foreground hover:border-primary/50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="font-bold">{p.shortName}</span>
                        {hasCustom && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" title="사용자 키 저장됨" />}
                      </div>
                      <p className="text-[10px] text-muted-foreground truncate mt-0.5">
                        {settings.models[p.id] || p.defaultModel}
                      </p>
                    </button>
                  );
                })}
              </div>
            </div>

            {tab === 'basic' && (
              <div className="space-y-3">
                <div className="rounded-lg bg-[hsl(218_45%_97%)] border border-[hsl(218_30%_88%)] px-3 py-2 flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">현재 적용</span>
                  {savedKey ? (
                    <span className="font-bold text-emerald-700 inline-flex items-center gap-1 tabular-nums">
                      <ShieldCheck className="w-3.5 h-3.5" />{activeMeta.shortName} 사용자 키 ({maskKey(savedKey)})
                    </span>
                  ) : (
                    <span className="font-bold text-primary">
                      {activeMeta.shortName} · 서버 기본(.env)
                    </span>
                  )}
                </div>

                <label className="block space-y-1.5">
                  <span className="font-bold text-foreground">{activeMeta.name} API Key</span>
                  <div className="relative">
                    <input
                      type={showKey ? 'text' : 'password'}
                      value={draftKey}
                      onChange={(e) => setDraftKey(e.target.value)}
                      placeholder={activeMeta.placeholder}
                      autoComplete="off"
                      spellCheck={false}
                      data-testid="input-ai-api-key"
                      className="w-full rounded-lg border border-[hsl(218_30%_84%)] bg-white pl-3 pr-10 min-h-[42px] text-sm font-mono outline-none focus:border-primary"
                    />
                    <button
                      type="button"
                      onClick={() => setShowKey((v) => !v)}
                      aria-label={showKey ? '키 숨기기' : '키 보기'}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground p-1"
                    >
                      {showKey ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </label>

                <p className="text-[11px] text-muted-foreground leading-relaxed">
                  키·설정은 이 브라우저에만 저장되며, AI 호출 시 요청 헤더로만 전달되고 서버 DB나 로그에 저장되지 않아요.
                </p>
              </div>
            )}

            {tab === 'advanced' && (
              <div className="space-y-4">
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-foreground">사용 모델 ({activeMeta.name})</span>
                    {activeModel !== activeMeta.defaultModel && (
                      <button
                        type="button"
                        onClick={() => updateModel(activeMeta.defaultModel)}
                        className="text-[11px] font-bold text-primary hover:underline"
                      >
                        기본값 ({activeMeta.defaultModel})
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {activeMeta.presets.map((preset) => {
                      const selected = activeModel === preset.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() => updateModel(preset.id)}
                          data-testid={`button-model-${preset.id}`}
                          aria-pressed={selected}
                          className={`rounded-lg border px-3 py-2 text-left transition-colors ${
                            selected
                              ? 'border-primary bg-[hsl(218_85%_96%)] text-primary'
                              : 'border-[hsl(218_30%_86%)] bg-white hover:border-primary/50'
                          }`}
                        >
                          <p className="font-bold text-xs leading-tight">{preset.label}</p>
                          <p className="text-[10px] text-muted-foreground mt-0.5">{preset.desc}</p>
                        </button>
                      );
                    })}
                  </div>
                  <label className="block space-y-1 pt-1">
                    <span className="text-[11px] text-muted-foreground">모델 ID 직접 입력</span>
                    <input
                      type="text"
                      value={settings.models[settings.provider] ?? activeMeta.defaultModel}
                      onChange={(e) => updateModel(e.target.value)}
                      spellCheck={false}
                      data-testid="input-ai-model"
                      className="w-full rounded-lg border border-[hsl(218_30%_84%)] bg-white px-3 min-h-[38px] text-xs font-mono outline-none focus:border-primary"
                    />
                  </label>
                </div>

                <div className="space-y-2">
                  <span className="font-bold text-foreground block">Reasoning Effort (추론 강도)</span>
                  <div className="grid grid-cols-4 gap-1.5" role="group" aria-label="Reasoning Effort 선택">
                    {EFFORTS.map((ef) => {
                      const selected = settings.effort === ef.id;
                      return (
                        <button
                          key={ef.id}
                          type="button"
                          onClick={() => updateEffort(ef.id)}
                          data-testid={`button-effort-${ef.id}`}
                          aria-pressed={selected}
                          className={`rounded-lg border px-2 py-2 text-center transition-colors ${
                            selected
                              ? 'border-primary bg-primary text-white'
                              : 'border-[hsl(218_30%_86%)] bg-white text-foreground hover:border-primary/50'
                          }`}
                        >
                          <p className="font-bold text-xs">{ef.label}</p>
                          <p className={`text-[10px] mt-0.5 ${selected ? 'opacity-85' : 'text-muted-foreground'}`}>{ef.desc}</p>
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[11px] text-muted-foreground leading-relaxed">
                    높을수록 동선·조건을 더 깊게 고민하지만 응답 시간이 길어집니다. 일정 생성에는 <b>Low</b> 또는 <b>Medium</b>을 권장해요.
                  </p>
                </div>
              </div>
            )}

            {status && (
              <div
                role={status.ok ? 'status' : 'alert'}
                data-testid="status-ai-settings"
                className={`rounded-lg px-3 py-2 flex items-start gap-2 border font-medium leading-relaxed ${
                  status.ok
                    ? 'bg-[hsl(150_45%_95%)] border-[hsl(150_40%_80%)] text-[hsl(155_50%_24%)]'
                    : 'bg-[hsl(4_80%_96%)] border-[hsl(4_70%_85%)] text-destructive'
                }`}
              >
                {status.ok ? (
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                ) : (
                  <CircleAlert className="w-4 h-4 shrink-0 mt-0.5" />
                )}
                <span>{status.message}</span>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[hsl(218_30%_90%)]">
              {savedKey ? (
                <button
                  type="button"
                  onClick={handleResetProviderKey}
                  disabled={busy}
                  data-testid="button-reset-ai-key"
                  className="inline-flex items-center gap-1 text-xs font-bold text-muted-foreground hover:text-destructive min-h-[38px]"
                >
                  <RotateCcw className="w-3.5 h-3.5" />키 초기화
                </button>
              ) : (
                <span className="text-[11px] text-muted-foreground">
                  {activeMeta.shortName} · <b className="text-foreground">{activeModel}</b> · {settings.effort}
                </span>
              )}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleVerify()}
                  disabled={busy}
                  data-testid="button-verify-ai-key"
                  className="rounded-lg border border-[hsl(218_30%_84%)] bg-white px-3.5 min-h-[40px] text-xs font-bold text-foreground hover:border-primary disabled:opacity-50"
                >
                  {busy ? '확인 중…' : '연결 테스트'}
                </button>
                <button
                  type="button"
                  onClick={() => void handleSave()}
                  disabled={busy}
                  data-testid="button-save-ai-key"
                  className="rounded-lg bg-primary text-white px-4 min-h-[40px] text-xs font-bold hover:bg-[hsl(228_80%_48%)] disabled:opacity-50"
                >
                  저장 및 적용
                </button>
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
