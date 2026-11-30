//! Only split a shell program when every command is a literal, linear command.
//! Parsing is for policy inspection only: execution always receives the original
//! script, preserving pipelines, short-circuiting and the shell's own semantics.
use tree_sitter::Parser;

// Bash/Zsh policy inspection only. PowerShell uses its native Parser AST at
// the editor's submit boundary; prefix call operators must not use this gate.
pub(super) fn contains_background_operator(script: &str) -> bool {
    let mut parser = Parser::new();
    if parser
        .set_language(&tree_sitter_bash::LANGUAGE.into())
        .is_err()
    {
        return true;
    }
    let Some(tree) = parser.parse(script, None) else {
        return true;
    };
    let mut stack = vec![tree.root_node()];
    while let Some(node) = stack.pop() {
        if !node.is_named() && matches!(node.kind(), "&" | "&!" | "coproc") {
            return true;
        }
        if node.kind() == "command_name" && node.utf8_text(script.as_bytes()).ok() == Some("coproc")
        {
            return true;
        }
        let mut cursor = node.walk();
        stack.extend(node.children(&mut cursor));
    }
    false
}

// Both `bash -n` and `zsh -n` can accept EOF in a heredoc even though an
// interactive editor would wait for more input. Require the mature grammar's
// explicit closing node for each heredoc, without treating unrelated Zsh
// grammar errors as syntax failures.
pub(super) fn has_incomplete_heredoc(script: &str) -> bool {
    let mut parser = Parser::new();
    if parser
        .set_language(&tree_sitter_bash::LANGUAGE.into())
        .is_err()
    {
        return true;
    }
    let Some(tree) = parser.parse(script, None) else {
        return true;
    };
    let mut stack = vec![tree.root_node()];
    while let Some(node) = stack.pop() {
        if node.kind() == "heredoc_start" {
            let complete = node.parent().is_some_and(|parent| {
                let mut cursor = parent.walk();
                parent.kind() == "heredoc_redirect"
                    && parent
                        .named_children(&mut cursor)
                        .any(|child| child.kind() == "heredoc_end" && !child.is_missing())
            });
            if !complete {
                return true;
            }
        }
        let mut cursor = node.walk();
        stack.extend(node.children(&mut cursor));
    }
    false
}

pub(super) fn contains_shell_comment(script: &str) -> bool {
    let mut parser = Parser::new();
    if parser
        .set_language(&tree_sitter_bash::LANGUAGE.into())
        .is_err()
    {
        return true;
    }
    let Some(tree) = parser.parse(script, None) else {
        return true;
    };
    let mut stack = vec![tree.root_node()];
    while let Some(node) = stack.pop() {
        if node.kind() == "comment" {
            return true;
        }
        let mut cursor = node.walk();
        stack.extend(node.children(&mut cursor));
    }
    false
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum InteractiveShellExitHazard {
    ErrexitOption,
    ShellExit,
    ShellExec,
}

impl InteractiveShellExitHazard {
    pub(super) fn rejection_message(self) -> &'static str {
        match self {
            Self::ErrexitOption => "TERMINAL_INPUT_UNSUPPORTED: top-level set -e / errexit persists in the shared interactive shell and terminates the terminal on a later error; wrap fail-fast scripts in a subshell such as ( set -e; ... ) or bash -ec; no input was sent",
            Self::ShellExit => "TERMINAL_INPUT_UNSUPPORTED: top-level exit/logout would terminate the shared interactive shell; run exit inside a subshell such as ( ...; exit 1 ) or bash -c instead; no input was sent",
            Self::ShellExec => "TERMINAL_INPUT_UNSUPPORTED: top-level exec with a command would replace the shared interactive shell and disconnect the terminal; run the command directly or inside a subshell instead; no input was sent",
        }
    }
}

fn literal_shell_word<'a>(script: &'a str, node: tree_sitter::Node<'_>) -> Option<&'a str> {
    let target = if node.kind() == "command_name" {
        if node.named_child_count() != 1 {
            return None;
        }
        node.named_child(0)?
    } else {
        node
    };
    let raw = &script[target.byte_range()];
    match target.kind() {
        "word" | "number" => Some(raw),
        "raw_string" => raw.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')),
        "string" => {
            let mut cursor = target.walk();
            let plain = target
                .named_children(&mut cursor)
                .all(|child| child.kind() == "string_content");
            plain
                .then(|| raw.strip_prefix('"').and_then(|s| s.strip_suffix('"')))
                .flatten()
        }
        _ => None,
    }
}

fn set_enables_errexit(args: &[Option<&str>]) -> bool {
    let mut index = 0;
    while index < args.len() {
        let Some(arg) = args[index] else {
            index += 1;
            continue;
        };
        if arg == "--" || arg == "-" {
            break;
        }
        if let Some(flags) = arg.strip_prefix('-') {
            if flags.is_empty() {
                break;
            }
            let bytes = flags.as_bytes();
            let mut pos = 0;
            while pos < bytes.len() {
                match bytes[pos] {
                    b'e' => return true,
                    b'o' => {
                        let option = if pos + 1 < bytes.len() {
                            Some(&flags[pos + 1..])
                        } else {
                            index += 1;
                            args.get(index).copied().flatten()
                        };
                        if option == Some("errexit") {
                            return true;
                        }
                        break;
                    }
                    _ => pos += 1,
                }
            }
        } else if let Some(flags) = arg.strip_prefix('+') {
            if let Some(pos) = flags.find('o') {
                if pos + 1 == flags.len() {
                    index += 1;
                }
            }
        } else {
            break;
        }
        index += 1;
    }
    false
}

fn shopt_enables_errexit(args: &[Option<&str>]) -> bool {
    let mut set_flag = false;
    let mut o_flag = false;
    let mut index = 0;
    while index < args.len() {
        let Some(arg) = args[index] else {
            break;
        };
        if arg == "--" {
            index += 1;
            break;
        }
        if let Some(flags) = arg.strip_prefix('-') {
            if flags.is_empty() {
                break;
            }
            for byte in flags.bytes() {
                match byte {
                    b's' => set_flag = true,
                    b'o' => o_flag = true,
                    _ => {}
                }
            }
            index += 1;
        } else {
            break;
        }
    }
    set_flag && o_flag && args[index..].contains(&Some("errexit"))
}

fn setopt_enables_errexit(args: &[Option<&str>]) -> bool {
    let mut index = 0;
    let mut options_done = false;
    while index < args.len() {
        let Some(arg) = args[index] else {
            index += 1;
            continue;
        };
        if !options_done && arg == "--" {
            options_done = true;
            index += 1;
            continue;
        }
        if !options_done && arg.starts_with('-') && arg.len() > 1 {
            if arg[1..].bytes().any(|byte| byte == b'e') {
                return true;
            }
            index += 1;
            continue;
        }
        let normalized: String = arg
            .chars()
            .filter(|ch| *ch != '_')
            .flat_map(char::to_lowercase)
            .collect();
        if normalized == "errexit" {
            return true;
        }
        index += 1;
    }
    false
}

fn exec_replaces_shell(args: &[Option<&str>]) -> bool {
    let mut index = 0;
    while index < args.len() {
        match args[index] {
            Some("--") => return index + 1 < args.len(),
            Some("-a") => {
                index += 2;
                continue;
            }
            Some(arg) if arg.starts_with('-') && arg.len() > 1 => {
                let flags = &arg[1..];
                if flags.bytes().all(|byte| matches!(byte, b'c' | b'l')) {
                    index += 1;
                    continue;
                }
                if flags.starts_with('a') && flags.len() > 1 {
                    index += 1;
                    continue;
                }
                return true;
            }
            _ => return true,
        }
    }
    false
}

fn classify_top_level_command(
    script: &str,
    command: tree_sitter::Node<'_>,
) -> Option<InteractiveShellExitHazard> {
    let mut cursor = command.walk();
    let mut name: Option<&str> = None;
    let mut args: Vec<Option<&str>> = Vec::new();
    for child in command.named_children(&mut cursor) {
        match child.kind() {
            "variable_assignment"
            | "file_redirect"
            | "heredoc_redirect"
            | "herestring_redirect"
            | "comment" => continue,
            "command_name" => {
                name = literal_shell_word(script, child);
            }
            _ => {
                if name.is_some() {
                    args.push(literal_shell_word(script, child));
                }
            }
        }
    }
    let mut effective_name = name?;
    let mut arg_slice = args.as_slice();
    while effective_name == "builtin" {
        let Some((first, rest)) = arg_slice.split_first() else {
            return None;
        };
        effective_name = (*first)?;
        arg_slice = rest;
    }
    match effective_name {
        "exit" | "logout" => Some(InteractiveShellExitHazard::ShellExit),
        "set" if set_enables_errexit(arg_slice) => Some(InteractiveShellExitHazard::ErrexitOption),
        "shopt" if shopt_enables_errexit(arg_slice) => {
            Some(InteractiveShellExitHazard::ErrexitOption)
        }
        "setopt" if setopt_enables_errexit(arg_slice) => {
            Some(InteractiveShellExitHazard::ErrexitOption)
        }
        "exec" if exec_replaces_shell(arg_slice) => Some(InteractiveShellExitHazard::ShellExec),
        _ => None,
    }
}

/// Detect top-level shell commands that terminate or arm errexit on the shared
/// interactive shell. Commands inside subshells, substitutions, strings,
/// comments, or heredocs do not affect the parent interactive shell.
pub(super) fn interactive_shell_exit_hazard(script: &str) -> Option<InteractiveShellExitHazard> {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_bash::LANGUAGE.into())
        .ok()?;
    let tree = parser.parse(script, None)?;
    let mut stack = vec![tree.root_node()];
    while let Some(node) = stack.pop() {
        match node.kind() {
            "subshell"
            | "command_substitution"
            | "process_substitution"
            | "function_definition"
            | "heredoc_body"
            | "raw_string"
            | "string"
            | "ansi_c_string"
            | "comment" => continue,
            "command" => {
                if let Some(hazard) = classify_top_level_command(script, node) {
                    return Some(hazard);
                }
                continue;
            }
            _ => {}
        }
        let mut cursor = node.walk();
        let children: Vec<_> = node.children(&mut cursor).collect();
        for child in children.into_iter().rev() {
            stack.push(child);
        }
    }
    None
}

pub(super) fn literal_command_chain(script: &str) -> Option<Vec<&str>> {
    // Bound parser work even when a caller reaches classification before validation.
    if script.len() > 8192 {
        return None;
    }
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_bash::LANGUAGE.into())
        .ok()?;
    let tree = parser.parse(script, None)?;
    let root = tree.root_node();
    if root.has_error() {
        return None;
    }
    let mut stack = vec![root];
    let mut commands = Vec::new();
    while let Some(node) = stack.pop() {
        match node.kind() {
            "program" | "list" | "pipeline" => {
                let mut cursor = node.walk();
                let children: Vec<_> = node.children(&mut cursor).collect();
                for child in children.into_iter().rev() {
                    if child.is_named() {
                        stack.push(child);
                    } else if !matches!(child.kind(), ";" | "&&" | "||" | "|") {
                        return None;
                    }
                }
            }
            "command" => {
                let mut cursor = node.walk();
                for child in node.named_children(&mut cursor) {
                    let word = if child.kind() == "command_name" {
                        if child.named_child_count() != 1 {
                            return None;
                        }
                        child.named_child(0)?
                    } else {
                        child
                    };
                    if !matches!(word.kind(), "word" | "number") {
                        return None;
                    }
                    let text = &script[word.byte_range()];
                    // Exclude shell expansion, quoting, escape syntax and globs,
                    // even if the grammar represents one of them as a word.
                    if text.is_empty()
                        || !text
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"_./-:=@,%+".contains(&c))
                    {
                        return None;
                    }
                }
                commands.push(&script[node.byte_range()]);
            }
            _ => return None,
        }
    }
    (!commands.is_empty()).then_some(commands)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn heredocs_require_explicit_ast_end_nodes_without_restricting_other_zsh_syntax() {
        for script in [
            "printf forbidden\ncat <<EOF\nmissing end",
            "cat <<'EOF'",
            "cat <<EOF\nEOF\ncat <<BAR\nmissing",
        ] {
            assert!(has_incomplete_heredoc(script), "{script:?}");
        }
        for script in [
            "cat <<'EOF'\ntext\nEOF",
            "cat <<-EOF\n\ttext\n\tEOF",
            "for item (one two) print $item",
            "printf '<<EOF'\n",
            "cat <<EOF\nEOF\ncat <<BAR\nBAR",
        ] {
            assert!(!has_incomplete_heredoc(script), "{script:?}");
        }
    }

    #[test]
    fn comment_gate_uses_grammar_nodes_not_hash_characters_in_literals_or_heredocs() {
        assert!(contains_shell_comment(
            "printf before\n#'unterminated as code"
        ));
        assert!(contains_shell_comment(
            "for item (a b) print $item\n# comment"
        ));
        assert!(!contains_shell_comment(
            "printf '%s' '#literal'\nprintf done"
        ));
        assert!(!contains_shell_comment("cat <<'EOF'\n# literal body\nEOF"));
    }

    #[test]
    fn stage_one_ampersand_gate_distinguishes_literals_and_operators() {
        for script in [
            "sleep 1 &",
            "sleep 1 &!",
            "sleep 1 &|",
            "(sleep 1 &)",
            "echo $(sleep 1 &)",
            "coproc sleep 1",
            "for x (a b) print $x &!",
            "& 'C:\\Program Files\\tool.exe'",
        ] {
            assert!(contains_background_operator(script), "{script}");
        }
        for script in [
            "printf '&'",
            "printf \"&\"",
            "printf \\&",
            "true && pwd",
            "printf x 2>&1",
        ] {
            assert!(!contains_background_operator(script), "{script}");
        }
    }

    #[test]
    fn inspects_every_literal_command_without_changing_execution_order() {
        assert_eq!(
            literal_command_chain("pwd\nls -la && printf ok | cat; rm ./old"),
            Some(vec!["pwd", "ls -la", "printf ok", "cat", "rm ./old"])
        );
    }

    #[test]
    fn complex_or_incomplete_shell_programs_are_never_split() {
        for script in [
            "echo $(pwd)",
            "echo $HOME",
            "echo *",
            "echo 'a; rm x'",
            "A=1 pwd",
            "pwd > output",
            "pwd & ls",
            "if true; then pwd; fi",
            "cat <<'EOF'\ntext\nEOF",
            "printf ok\n# comment\npwd",
            "echo \"unterminated",
            "echo \\x",
            "echo {a,b}",
        ] {
            assert_eq!(literal_command_chain(script), None, "{script}");
        }
    }

    #[test]
    fn interactive_shell_exit_hazard_blocks_top_level_exit_errexit_and_exec() {
        for script in [
            "set -e\necho hi",
            "set -eu",
            "set -euo pipefail",
            "set -o errexit",
            "set -uo errexit",
            "set -oerrexit",
            "set \"-e\"",
            "set '-e'",
            "builtin set -e",
            "if true; then set -e; fi",
            "{ set -e; echo hi; }",
            "shopt -os errexit",
            "shopt -s -o errexit",
            "setopt errexit",
            "setopt ERR_EXIT",
            "setopt -e",
        ] {
            assert_eq!(
                interactive_shell_exit_hazard(script),
                Some(InteractiveShellExitHazard::ErrexitOption),
                "{script:?}"
            );
        }

        for script in [
            "exit",
            "exit 0",
            "false || exit 1",
            "logout",
            "builtin exit 2",
            "if [ ! -f foo ]; then exit 1; fi",
        ] {
            assert_eq!(
                interactive_shell_exit_hazard(script),
                Some(InteractiveShellExitHazard::ShellExit),
                "{script:?}"
            );
        }

        for script in [
            "exec bash",
            "exec -l /bin/zsh",
            "exec -a custom sh",
            "exec -- /bin/sh",
            "builtin exec bash",
        ] {
            assert_eq!(
                interactive_shell_exit_hazard(script),
                Some(InteractiveShellExitHazard::ShellExec),
                "{script:?}"
            );
        }

        for safe in [
            "( set -e; mkdir -p /tmp/x && false )",
            "( exit 1 )",
            "bash -ec 'set -e; exit 1'",
            "sh -c \"set -e; cmd\"",
            "cat <<'EOF'\n#!/usr/bin/env bash\nset -euo pipefail\nexit 0\nEOF",
            "printf 'set -e\\nexit 0\\n'",
            "echo \"exec bash\"",
            "# set -e\necho ok",
            "set +e",
            "set +eu",
            "set +o errexit",
            "set -- -e foo",
            "set - -e foo",
            "set -x",
            "set -o pipefail",
            "shopt -s globstar",
            "shopt -u -o errexit",
            "setopt noerrexit",
            "unsetopt errexit",
            "command -v exit",
            "exec 3>&1",
            "exec >/tmp/out 2>&1",
            "out=$(set -e; echo hi)",
            "diff <(set -e; echo a) <(exit 0)",
            "helper() { set -e; exit 1; }",
        ] {
            assert_eq!(interactive_shell_exit_hazard(safe), None, "{safe:?}");
        }
    }
}
