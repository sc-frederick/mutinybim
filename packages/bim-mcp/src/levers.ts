/**
 * Experiment (#1091), off unless MUTINYBIM_AGENT_LEVERS=1: changes that aim to cut an agent's turns and the
 * context it re-sends each turn, measured with MutinyBench before any of them is proposed.
 *
 * - The instructions and the index send a script straight to bim_run_script, which already stops on an error
 *   with its line; bim_check_output stays for a lint without running.
 * - bim_model_summary without model_id reads the server's only model.
 */
export const agentLevers = (): boolean => process.env.MUTINYBIM_AGENT_LEVERS === "1";
