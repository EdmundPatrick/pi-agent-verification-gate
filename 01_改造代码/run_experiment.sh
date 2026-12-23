#!/usr/bin/env bash
# Experiment runner: harbor + (baseline | gated) pi agent + deepseek-flash.
#
# Usage:
#   ./run_experiment.sh <baseline|treatment|ablation> <job-name> <dataset@version> <task> [task...]
#
# baseline  -> pi_baseline:PiBaseline   (original agent, no extension)
# treatment -> pi_gated:PiGated         (PI_GATE_MODE=full)
# ablation  -> pi_gated:PiGated         (PI_GATE_MODE=contract: prompt contract + tool, no blocking)
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
: "${DEEPSEEK_API_KEY:?Set DEEPSEEK_API_KEY}"
export PYTHONPATH="$HERE:${PYTHONPATH:-}"
mkdir -p jobs
COND="$1"; JOB="$2"; DATASET="$3"; shift 3
TASKS=("$@")

case "$COND" in
  baseline)  AGENT="pi_baseline:PiBaseline"; export PI_GATE_MODE="off" ;;
  treatment) AGENT="pi_gated:PiGated";       export PI_GATE_MODE="full" ;;
  ablation)  AGENT="pi_gated:PiGated";       export PI_GATE_MODE="contract" ;;
  *) echo "unknown condition: $COND" >&2; exit 2 ;;
esac



ARGS=(harbor run
  -d "$DATASET"
  -a "$AGENT"
  -m deepseek/deepseek-flash
  --ak version=1.6.0
  --ae "DEEPSEEK_API_KEY=$DEEPSEEK_API_KEY"
  --ak disable_web_search=true
  -n "${N_CONCURRENT:-2}"
  -y
  -o "jobs/$JOB")



for t in "${TASKS[@]}"; do
  ARGS+=(-i "$t")
done

echo ">>> condition=$COND job=$JOB dataset=$DATASET mode=$PI_GATE_MODE"

"${ARGS[@]}"
