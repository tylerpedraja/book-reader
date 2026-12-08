# The audiobook maker's RunPod image: RunPod's PyTorch image (ssh, CUDA, torch) with Chatterbox,
# its voice model and a CUDA llama-server already in place, so a new pod is ready in minutes
# instead of building everything (pod_setup.sh skips what it finds here). Built by
# .github/workflows/pod-image.yml. Nothing secret goes in: the director's model (Qwen3-14B) is
# still fetched at start, and keys never reach the pod.
FROM runpod/pytorch:1.4.1-cu1281-torch280-ubuntu2404

ENV PIP_BREAK_SYSTEM_PACKAGES=1 PIP_ROOT_USER_ACTION=ignore DEBIAN_FRONTEND=noninteractive \
    HF_HOME=/opt/hf PATH=/usr/local/cuda/bin:$PATH CUDACXX=/usr/local/cuda/bin/nvcc

# Chatterbox beside the image's own torch, pinned to the set that works on the desktop
RUN pip install --no-cache-dir --no-deps chatterbox-tts==0.1.7 s3tokenizer==0.3.0 diffusers==0.29.0 resemble-perth==1.0.1 \
      conformer==0.3.2 omegaconf==2.4.0 antlr4-python3-runtime==4.9.3 pyloudnorm==0.2.0 onnx==1.23.2 ml_dtypes==0.7.0 && \
    pip install --no-cache-dir librosa==0.11.0 numpy==2.2.6 soundfile==0.14.0 transformers==4.57.3 tokenizers==0.22.2 \
      safetensors==0.8.0 huggingface_hub==0.36.2 einops pillow protobuf && \
    python3 -c "from chatterbox.tts import ChatterboxTTS; ChatterboxTTS.from_pretrained(device='cpu')"

# llama-server for every GPU the desktop may rent: A100 (80), RTX 30xx/A-series (86), 40xx/Ada/L40 (89), Blackwell (120).
# Not tuned to the build machine's CPU (GGML_NATIVE=OFF): a native build used AVX-512 and crashed
# ("illegal instruction") on pods with AMD EPYC Zen 3 CPUs.
RUN apt-get update -qq && apt-get install -y -qq cmake git build-essential && rm -rf /var/lib/apt/lists/* && \
    git clone -q --depth 1 https://github.com/ggml-org/llama.cpp /tmp/llama.cpp && \
    cmake -S /tmp/llama.cpp -B /tmp/llama.cpp/build -DGGML_CUDA=ON -DGGML_NATIVE=OFF -DLLAMA_CURL=OFF -DBUILD_SHARED_LIBS=OFF \
      -DCMAKE_CUDA_ARCHITECTURES="80;86;89;120" && \
    cmake --build /tmp/llama.cpp/build -j"$(nproc)" --target llama-server && \
    install -D /tmp/llama.cpp/build/bin/llama-server /opt/llama/llama-server && rm -rf /tmp/llama.cpp && \
    touch /opt/br-image
