# Sets up a rented RunPod GPU for the audiobook maker (server.ts sends this over ssh: bash -s IDLE_MIN MAX_HOURS).
# Installs Chatterbox and builds llama.cpp, fetches the director's model, starts llama-server on
# 127.0.0.1:8080 (reached through an ssh tunnel), and starts a watchdog that deletes this pod when
# nothing has touched /workspace/br/alive for IDLE_MIN minutes, or after MAX_HOURS in all. No keys
# of the user's come here: the pod deletes itself with the key RunPod gives every pod.
set -e
trap 'echo "SETUP-FAILED at line $LINENO"' ERR  # the line only: commands here can hold the pod's own key
IDLE_MIN=${1:-20}; MAX_HOURS=${2:-12}
W=/workspace/br; mkdir -p $W/voices $W/work $W/models; cd $W
touch $W/alive

# the watchdog first, so a setup that hangs still ends
eval "$(tr '\0' '\n' < /proc/1/environ | grep -E '^RUNPOD_(POD_ID|API_KEY)=' | sed 's/^/export /')"
cat > $W/watchdog.sh <<EOF
start=\$(date +%s)
while sleep 60; do
  now=\$(date +%s); idle=\$(( now - \$(stat -c %Y $W/alive) ))
  if [ \$idle -gt $(( IDLE_MIN * 60 )) ] || [ \$(( now - start )) -gt $(( MAX_HOURS * 3600 )) ]; then
    echo "\$(date) idle \$idle s: deleting pod"
    runpodctl remove pod \$RUNPOD_POD_ID || runpodctl pod delete \$RUNPOD_POD_ID
  fi
done
EOF
pgrep -f watchdog.sh >/dev/null || ( setsid nohup bash $W/watchdog.sh > $W/watchdog.log 2>&1 < /dev/null & )  # detached: not ours to wait for

LLAMA=llama.cpp/build/bin/llama-server
if [ -f /opt/br-image ]; then
  # the ready-made image (pod/Dockerfile): only the director's model to fetch
  LLAMA=/opt/llama/llama-server
  [ -s $W/models/Qwen3-14B-Q4_K_M.gguf ] || python3 -c "from huggingface_hub import hf_hub_download as d; d('Qwen/Qwen3-14B-GGUF', 'Qwen3-14B-Q4_K_M.gguf', local_dir='$W/models')" > $W/model.log 2>&1     || { tail -5 $W/model.log; exit 1; }
elif [ ! -f $W/ready ]; then
  export DEBIAN_FRONTEND=noninteractive PIP_ROOT_USER_ACTION=ignore PIP_BREAK_SYSTEM_PACKAGES=1  # the image's python is the system one
  export PATH=/usr/local/cuda/bin:$PATH CUDACXX=/usr/local/cuda/bin/nvcc  # ssh sessions miss the image's cuda path
  ( apt-get update -qq && apt-get install -y -qq cmake git build-essential ) > $W/apt.log 2>&1 & APT=$!
  # Chatterbox and what it needs, beside the image's own torch (its pins would replace torch)
  # pinned to the set that works on the desktop (chatterbox's own pins clash with the image's torch)
  pip install --no-deps chatterbox-tts==0.1.7 s3tokenizer==0.3.0 diffusers==0.29.0 resemble-perth==1.0.1 conformer==0.3.2 \
    omegaconf==2.4.0 antlr4-python3-runtime==4.9.3 pyloudnorm==0.2.0 onnx==1.23.2 ml_dtypes==0.7.0 > $W/pip.log 2>&1 || { tail -30 $W/pip.log; exit 1; }
  pip install librosa==0.11.0 numpy==2.2.6 soundfile==0.14.0 transformers==4.57.3 tokenizers==0.22.2 safetensors==0.8.0 \
    huggingface_hub==0.36.2 einops pillow protobuf >> $W/pip.log 2>&1 || { tail -30 $W/pip.log; exit 1; }
  # the models, fetched while llama.cpp builds
  python3 -c "from huggingface_hub import hf_hub_download as d; d('Qwen/Qwen3-14B-GGUF', 'Qwen3-14B-Q4_K_M.gguf', local_dir='$W/models')" > $W/model.log 2>&1 &
  python3 -c "
from chatterbox.tts import ChatterboxTTS
ChatterboxTTS.from_pretrained(device='cpu')" > $W/voice-models.log 2>&1 &
  wait $APT || true
  [ -d llama.cpp ] || git clone -q --depth 1 https://github.com/ggml-org/llama.cpp
  cmake -S llama.cpp -B llama.cpp/build -DGGML_CUDA=ON -DGGML_NATIVE=OFF -DLLAMA_CURL=OFF -DCMAKE_CUDA_ARCHITECTURES=native > $W/build.log 2>&1
  cmake --build llama.cpp/build -j --target llama-server >> $W/build.log 2>&1
  wait
  [ -s $W/models/Qwen3-14B-Q4_K_M.gguf ] && [ -x $LLAMA ] && ! grep -q Error $W/voice-models.log || { tail -5 $W/build.log $W/voice-models.log $W/model.log; exit 1; }
  touch $W/ready
fi

pgrep -f llama-server >/dev/null || ( setsid nohup $LLAMA -m $W/models/Qwen3-14B-Q4_K_M.gguf -ngl 99 -c 16384 \
  --port 8080 --host 127.0.0.1 > $W/llama.log 2>&1 < /dev/null & )
for i in $(seq 1 120); do curl -sf http://127.0.0.1:8080/health >/dev/null && break; sleep 2; done
curl -sf http://127.0.0.1:8080/health >/dev/null && echo POD-READY || { tail -20 $W/llama.log; exit 1; }
