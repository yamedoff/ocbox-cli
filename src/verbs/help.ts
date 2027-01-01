export const HELP = `Run your project on any machine

USAGE
  ocbox <command> [options]

WORK ON A MACHINE
  run      Send your edits and run a command there
  push     Send the project to a box, with a push right
  pull     Bring files that changed there back
  use      Choose the machine this project runs on
  ssh      Open a shell in the project's folder there
  claude   Work with Claude Code there, with your own subscription
  codex    Work with Codex there, with your own subscription
  mcp      Give an AI agent the same commands

OPENCLOUDBOX BOXES
  login    Sign in
  logout   Sign out
  create   Create a box and use it for this project
  ls       List your boxes
  open     Open a port of a box in your browser
  stop     Stop a box and keep its files
  pause    Pause a box and keep its running programs too
  rm       Delete a box

MACHINES
  ssh:me@example.com   a machine you can reach with ssh
  docker:my-app        a running container
  box:ses_1234         an OpenCloudBox box, the only kind that needs an account

EXAMPLE
  ocbox use ssh:me@example.com
  ocbox run npm test

\`ocbox <command> --help\` tells more.
`
