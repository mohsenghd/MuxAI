# Python 3, standard library only. Set MUXAI_API_KEY (and MUXAI_API_URL) first.
import json
import os
import urllib.error
import urllib.request

API = os.environ.get("MUXAI_API_URL", "http://127.0.0.1:4000")
KEY = os.environ["MUXAI_API_KEY"]


def post(path, body):
    request = urllib.request.Request(
        API + path,
        data=json.dumps(body).encode(),
        headers={"Authorization": "Bearer " + KEY, "Content-Type": "application/json"},
    )
    return urllib.request.urlopen(request, timeout=60)


body = {
    "model": "muxai-demo-small",
    "messages": [{"role": "user", "content": "Say hello. [[demo:tokens=20]]"}],
    "max_tokens": 50,
}
with post("/v1/chat/completions", body) as response:
    reply = json.load(response)
print(reply["choices"][0]["message"]["content"])
print(reply["usage"]["prompt_tokens"], "in,", reply["usage"]["completion_tokens"], "out")

with post("/v1/chat/completions", {**body, "stream": True}) as response:
    for raw in response:
        line = raw.decode().strip()
        if not line.startswith("data: ") or line == "data: [DONE]":
            continue
        chunk = json.loads(line[6:])
        if chunk["choices"]:
            print(chunk["choices"][0]["delta"].get("content", ""), end="", flush=True)
print()

try:
    post("/v1/chat/completions", {**body, "model": "no-such-model"})
except urllib.error.HTTPError as error:
    print(error.code, json.load(error)["error"]["code"])
