"""
Main entry point script for freezing the FastAPI application with PyInstaller.
Parses command line arguments (--port, --host, --vault-dir) and starts the Uvicorn server.
"""
import argparse
import os
import sys

# Ensure the backend directory is in sys.path so app module can be found
current_dir = os.path.dirname(os.path.abspath(__file__))
if current_dir not in sys.path:
    sys.path.insert(0, current_dir)

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Wallpaper Vault backend server")
    parser.add_argument("--port", type=int, default=8000, help="Port to listen on")
    parser.add_argument("--host", type=str, default="127.0.0.1", help="Host interface to bind to")
    parser.add_argument("--vault-dir", type=str, default=None, help="Path to a self-contained local vault directory")
    args, _unknown = parser.parse_known_args()

    # Set VAULT_DIR before importing settings / app.main
    if args.vault_dir:
        os.environ["VAULT_DIR"] = args.vault_dir

    import uvicorn
    from app.core.vault_lock import LOCK_CONFLICT_EXIT_CODE, VaultLockError

    print(f"Starting Wallpaper Vault backend server on {args.host}:{args.port}...")
    try:
        uvicorn.run("app.main:app", host=args.host, port=args.port, log_level="info")
    except VaultLockError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(LOCK_CONFLICT_EXIT_CODE)
