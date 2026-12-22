FROM vllm/vllm-openai:v0.10.2
ARG TORCH_CUDA_ARCH_LIST="12.0"
ENV TORCH_CUDA_ARCH_LIST=${TORCH_CUDA_ARCH_LIST}
RUN apt-get update && apt-get install -y --no-install-recommends git libgomp1 && rm -rf /var/lib/apt/lists/* \
    && python3 -m pip install --no-cache-dir pyarrow pandas safetensors \
    && python3 -P -c "import sys; assert sys.version_info >= (3, 11)"
ENV HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HOME=/tmp
WORKDIR /exp
USER 65534:65534
ENTRYPOINT ["python3","-P","-B","-u","/exp/runner_bootstrap.py"]
