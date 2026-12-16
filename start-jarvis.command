#!/bin/bash
cd "$(dirname "$0")"

if [ ! -d "node_modules" ]; then
  echo "Installing J.A.R.V.I.S. dependencies..."
  npm install
fi

if [ ! -f ".env" ]; then
  echo "First-time setup: configure your AI key..."
  npm run setup
fi

echo "Starting J.A.R.V.I.S. on http://localhost:3000 ..."
(
  sleep 3
  if [ -d "/Applications/Google Chrome.app" ]; then
    open -na "Google Chrome" --args --app=http://localhost:3000
  elif [ -d "/Applications/Microsoft Edge.app" ]; then
    open -na "Microsoft Edge" --args --app=http://localhost:3000
  else
    open http://localhost:3000 || xdg-open http://localhost:3000 2>/dev/null
  fi
) &

npm run dev
