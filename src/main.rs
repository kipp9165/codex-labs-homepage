mod authority;
mod conditions;
mod engine;
mod receipt;
mod replay;
mod routes;
mod signing;

use std::env;
use std::process;

fn print_usage() {
    eprintln!(
        "Usage:\n  cargo run --release -- scenario <input_path> <output_dir>\n  cargo run --release -- execution-proof <output_path>\n  cargo run --release -- governance-request <request_json> <registry_json> <policy_json>"
    );
}

fn main() {
    let args: Vec<String> = env::args().collect();

    let result = match args.get(1).map(String::as_str) {
        Some("scenario") if args.len() == 4 => engine::run_scenario(&args[2], &args[3]),
        Some("execution-proof") if args.len() == 3 => engine::run_execution_proof(&args[2]),
        Some("governance-request") if args.len() == 5 =>
            engine::run_governance_request(&args[2], &args[3], &args[4]),
        _ => {
            print_usage();
            process::exit(2);
        }
    };

    if let Err(err) = result {
        eprintln!("error: {err}");
        process::exit(1);
    }
}
