ssh vpsme "$(tr '\n' ';' <cmds|sed 's/;$//') camera $* --duration 600 --padding 35"
