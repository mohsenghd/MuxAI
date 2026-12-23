'use client';

import { Card, CardBody, CardHeader, CopyButton, Tabs, TabsContent, TabsList, TabsTrigger, toast } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { API_URL } from '@/lib/api/client';
import { api } from '@/lib/api/endpoints';

export function snippets(baseUrl: string, model: string) {
  const url = `${baseUrl}/v1/chat/completions`;
  return {
    curl: [
      `curl ${url} \\`,
      '  -H "Authorization: Bearer $MUXAI_API_KEY" \\',
      '  -H "Content-Type: application/json" \\',
      `  -d '{"model":"${model}","messages":[{"role":"user","content":"Hello"}]}'`,
    ].join('\n'),
    powershell: [
      '$body = @{',
      `  model    = "${model}"`,
      '  messages = @(@{ role = "user"; content = "Hello" })',
      '} | ConvertTo-Json -Depth 5',
      '',
      `Invoke-RestMethod -Method Post -Uri "${url}" \``,
      '  -Headers @{ Authorization = "Bearer $env:MUXAI_API_KEY" } `',
      '  -ContentType "application/json" -Body $body',
    ].join('\n'),
  };
}

export function HowToCall({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('api');
  const common = useTranslations('common');
  const models = useQuery({ queryKey: ['ws', workspaceId, 'models'], queryFn: api.models });
  const code = snippets(API_URL, models.data?.find((m) => m.kind === 'CHAT' && m.prices)?.id ?? '<MODEL_ID>');

  return (
    <Card>
      <CardHeader title={t('howToTitle')} description={t('howToHint')} />
      <CardBody>
        <Tabs defaultValue="curl">
          <TabsList>
            <TabsTrigger value="curl">cURL</TabsTrigger>
            <TabsTrigger value="powershell">PowerShell</TabsTrigger>
          </TabsList>
          {(['curl', 'powershell'] as const).map((kind) => (
            <TabsContent key={kind} value={kind} className="pt-3">
              <pre dir="ltr" tabIndex={0} className="overflow-x-auto rounded-md border border-border bg-surface-muted p-3 font-mono text-xs leading-relaxed">
                <code>{code[kind]}</code>
              </pre>
              <div className="mt-2 flex justify-end">
                <CopyButton
                  value={code[kind]}
                  label={common('copy')}
                  copiedLabel={common('copied')}
                  onFailure={() => toast.error(common('copyFailed'))}
                />
              </div>
            </TabsContent>
          ))}
        </Tabs>
      </CardBody>
    </Card>
  );
}
