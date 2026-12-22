FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends git libgomp1 && rm -rf /var/lib/apt/lists/* \
    && python3 -m pip install --no-cache-dir numpy scipy pandas pyarrow polars scikit-learn lightgbm xgboost matplotlib seaborn \
    && python3 -P -c "import sys; assert sys.version_info >= (3, 11)"
ENV HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HOME=/tmp
WORKDIR /exp
USER 65534:65534
ENTRYPOINT ["python3","-P","-B","-u","/exp/runner_bootstrap.py"]
