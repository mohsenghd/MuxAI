# Windows PowerShell 5.1 and PowerShell 7. Set $env:MUXAI_API_KEY (and MUXAI_API_URL) first.
$ErrorActionPreference = 'Stop'
$api = 'http://127.0.0.1:4000'
if ($env:MUXAI_API_URL) { $api = $env:MUXAI_API_URL }
if (-not $env:MUXAI_API_KEY) { throw 'set $env:MUXAI_API_KEY' }
$headers = @{ Authorization = "Bearer $($env:MUXAI_API_KEY)" }

'## models'
(Invoke-RestMethod -Uri "$api/v1/models" -Headers $headers).data.id

'## chat completion'
$body = @{
    model      = 'muxai-demo-small'
    messages   = @(@{ role = 'user'; content = 'Say hello. [[demo:tokens=20]]' })
    max_tokens = 50
} | ConvertTo-Json -Depth 5
$reply = Invoke-RestMethod -Method Post -Uri "$api/v1/chat/completions" -Headers $headers -ContentType 'application/json' -Body $body
$reply.choices[0].message.content
"tokens: $($reply.usage.prompt_tokens) in, $($reply.usage.completion_tokens) out"

'## streamed chat completion'
# Invoke-RestMethod waits for the whole body, so the stream is read with HttpWebRequest.
$request = [System.Net.HttpWebRequest]::Create("$api/v1/chat/completions")
$request.Method = 'POST'
$request.ContentType = 'application/json'
$request.Headers.Add('Authorization', "Bearer $($env:MUXAI_API_KEY)")
$bytes = [System.Text.Encoding]::UTF8.GetBytes('{"model":"muxai-demo-small","messages":[{"role":"user","content":"Say hello. [[demo:tokens=8]]"}],"max_tokens":50,"stream":true}')
$out = $request.GetRequestStream(); $out.Write($bytes, 0, $bytes.Length); $out.Close()
$response = $request.GetResponse()
$reader = New-Object System.IO.StreamReader($response.GetResponseStream(), [System.Text.Encoding]::UTF8)
try {
    while ($null -ne ($line = $reader.ReadLine())) {
        if (-not $line.StartsWith('data: ') -or $line -eq 'data: [DONE]') { continue }
        $chunk = $line.Substring(6) | ConvertFrom-Json
        if ($chunk.choices.Count -gt 0 -and $chunk.choices[0].delta.content) { Write-Host -NoNewline $chunk.choices[0].delta.content }
    }
    Write-Host ''
} finally {
    $reader.Close()
    $response.Close()
}

'## embeddings'
$embedding = Invoke-RestMethod -Method Post -Uri "$api/v1/embeddings" -Headers $headers -ContentType 'application/json' -Body '{"model":"muxai-demo-embed","input":"invoice rules"}'
"dimensions: $($embedding.data[0].embedding.Count)"

'## error: unknown model'
try {
    Invoke-RestMethod -Method Post -Uri "$api/v1/chat/completions" -Headers $headers -ContentType 'application/json' -Body '{"model":"no-such-model","messages":[{"role":"user","content":"hi"}]}'
} catch {
    "HTTP $([int]$_.Exception.Response.StatusCode)"
}
