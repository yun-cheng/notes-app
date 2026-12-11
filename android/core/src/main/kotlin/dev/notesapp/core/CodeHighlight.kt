package dev.notesapp.core

/**
 * Lightweight syntax tokenizer for code blocks, matching the web app's `codeLanguages.ts` and `styles.css`
 * `--code-*` token roles (`keyword`, `string`, `number`, `comment`, `title`, `type`, `meta`).
 */
object CodeHighlight {
    enum class Role { KEYWORD, STRING, NUMBER, COMMENT, TITLE, TYPE, META, PLAIN }
    data class Token(val text: String, val role: Role)

    private data class LangMeta(val id: String, val label: String, val aliases: List<String> = emptyList())

    private val LANGUAGES = listOf(
        LangMeta("c", "C", listOf("h")),
        LangMeta("csharp", "C#", listOf("cs", "c#")),
        LangMeta("cpp", "C++", listOf("c++", "cc", "hpp", "cxx")),
        LangMeta("css", "CSS"),
        LangMeta("diff", "Diff", listOf("patch")),
        LangMeta("go", "Go", listOf("golang")),
        LangMeta("graphql", "GraphQL", listOf("gql")),
        LangMeta("html", "HTML", listOf("xhtml")),
        LangMeta("java", "Java"),
        LangMeta("javascript", "JavaScript", listOf("js", "jsx", "mjs", "cjs")),
        LangMeta("json", "JSON", listOf("jsonc")),
        LangMeta("kotlin", "Kotlin", listOf("kt", "kts")),
        LangMeta("lua", "Lua"),
        LangMeta("markdown", "Markdown", listOf("md")),
        LangMeta("php", "PHP"),
        LangMeta("plaintext", "Plain text", listOf("text", "txt", "plain")),
        LangMeta("python", "Python", listOf("py")),
        LangMeta("r", "R"),
        LangMeta("ruby", "Ruby", listOf("rb")),
        LangMeta("rust", "Rust", listOf("rs")),
        LangMeta("bash", "Shell", listOf("sh", "shell", "zsh", "console")),
        LangMeta("sql", "SQL"),
        LangMeta("swift", "Swift"),
        LangMeta("typescript", "TypeScript", listOf("ts", "tsx", "mts")),
        LangMeta("xml", "XML", listOf("svg")),
        LangMeta("yaml", "YAML", listOf("yml")),
    )

    /** Canonical highlight language id (e.g. `"js"` -> `"javascript"`), or null when unknown or absent. */
    private fun canonicalLanguage(language: String?): String? {
        val raw = language?.trim()?.lowercase()?.takeIf { it.isNotEmpty() } ?: return null
        return LANGUAGES.firstOrNull { it.id == raw || raw in it.aliases }?.id
    }

    /** Display label for a code block's language, as the web app's `languageLabel`. */
    fun languageLabel(language: String?): String? {
        val trimmed = language?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        val lower = trimmed.lowercase()
        return LANGUAGES.firstOrNull { it.id == lower || lower in it.aliases }?.label ?: trimmed
    }

    /** Splits `code` into adjacent colored tokens for `language` (or a generic code pass when `language` is null). */
    fun tokenize(code: String, language: String?): List<Token> {
        if (code.isEmpty()) return emptyList()
        val lang = canonicalLanguage(language)
        if (lang == "plaintext") return listOf(Token(code, Role.PLAIN))
        if (language == null && code.length > 4000) return listOf(Token(code, Role.PLAIN))
        val raw = when (lang) {
            "diff" -> tokenizeDiff(code)
            "json" -> tokenizeJson(code)
            "yaml" -> tokenizeYaml(code)
            "html", "xml" -> tokenizeMarkup(code)
            "css" -> tokenizeCss(code)
            "markdown" -> tokenizeMarkdown(code)
            "sql" -> tokenizeSql(code)
            else -> tokenizeGeneral(code, lang)
        }
        return coalesce(raw)
    }

    private fun coalesce(tokens: List<Token>): List<Token> {
        val out = ArrayList<Token>(tokens.size)
        var role: Role? = null
        val buf = StringBuilder()
        fun flush() {
            val r = role ?: return
            if (buf.isNotEmpty()) {
                out.add(Token(buf.toString(), r))
                buf.setLength(0)
            }
        }
        for (t in tokens) {
            if (t.text.isEmpty()) continue
            if (t.role != role) {
                flush()
                role = t.role
            }
            buf.append(t.text)
        }
        flush()
        return out
    }

    private fun tokenizeDiff(code: String): List<Token> {
        val lines = code.split("\n")
        val out = ArrayList<Token>(lines.size)
        for ((i, line) in lines.withIndex()) {
            val role = when {
                line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ") -> Role.META
                line.startsWith("@@") -> Role.TITLE
                line.startsWith("+") -> Role.STRING
                line.startsWith("-") -> Role.META
                else -> Role.PLAIN
            }
            out.add(Token(if (i + 1 < lines.size) "$line\n" else line, role))
        }
        return out
    }

    private fun tokenizeJson(code: String): List<Token> {
        val out = mutableListOf<Token>()
        var i = 0
        while (i < code.length) {
            val c = code[i]
            when {
                c == '/' && i + 1 < code.length && code[i + 1] == '/' -> {
                    val start = i
                    while (i < code.length && code[i] != '\n') i++
                    out.add(Token(code.substring(start, i), Role.COMMENT))
                }
                c == '/' && i + 1 < code.length && code[i + 1] == '*' -> {
                    val start = i; i += 2
                    while (i + 1 < code.length && !(code[i] == '*' && code[i + 1] == '/')) i++
                    i = minOf(code.length, i + 2)
                    out.add(Token(code.substring(start, i), Role.COMMENT))
                }
                c == '"' -> {
                    val start = i
                    i = scanQuoted(code, i, '"')
                    var j = i
                    while (j < code.length && (code[j] == ' ' || code[j] == '\t')) j++
                    val isKey = j < code.length && code[j] == ':'
                    out.add(Token(code.substring(start, i), if (isKey) Role.TYPE else Role.STRING))
                }
                (c == '-' && i + 1 < code.length && code[i + 1].isDigit()) || c.isDigit() -> {
                    val start = i
                    if (code[i] == '-') i++
                    i = scanNumber(code, i)
                    out.add(Token(code.substring(start, i), Role.NUMBER))
                }
                c.isLetter() -> {
                    val start = i
                    while (i < code.length && (code[i].isLetterOrDigit() || code[i] == '_')) i++
                    val word = code.substring(start, i)
                    out.add(Token(word, if (word == "true" || word == "false" || word == "null") Role.NUMBER else Role.PLAIN))
                }
                else -> { out.add(Token(c.toString(), Role.PLAIN)); i++ }
            }
        }
        return out
    }

    private fun tokenizeYaml(code: String): List<Token> {
        val out = mutableListOf<Token>()
        val lines = code.split("\n")
        for ((idx, line) in lines.withIndex()) {
            val trimmed = line.trim()
            val colon = line.indexOf(':')
            when {
                trimmed.startsWith("#") -> out.add(Token(line, Role.COMMENT))
                trimmed == "---" || trimmed == "..." -> out.add(Token(line, Role.META))
                colon >= 0 && !trimmed.startsWith("\"") && !trimmed.startsWith("'") -> {
                    out.add(Token(line.substring(0, colon), Role.TYPE))
                    out.addAll(tokenizeYamlValue(line.substring(colon)))
                }
                else -> out.addAll(tokenizeYamlValue(line))
            }
            if (idx + 1 < lines.size) out.add(Token("\n", Role.PLAIN))
        }
        return out
    }

    private val YAML_LITERALS = setOf("true", "false", "null", "yes", "no")

    private fun tokenizeYamlValue(s: String): List<Token> {
        val out = mutableListOf<Token>()
        var i = 0
        while (i < s.length) {
            val c = s[i]
            when {
                c == '#' && (i == 0 || s[i - 1] == ' ' || s[i - 1] == '\t') -> {
                    out.add(Token(s.substring(i), Role.COMMENT)); break
                }
                c == '"' || c == '\'' -> {
                    val start = i; i = scanQuoted(s, i, c)
                    out.add(Token(s.substring(start, i), Role.STRING))
                }
                c.isDigit() && (i == 0 || !s[i - 1].isLetter()) -> {
                    val start = i; i = scanNumber(s, i)
                    out.add(Token(s.substring(start, i), Role.NUMBER))
                }
                c.isLetter() -> {
                    val start = i
                    while (i < s.length && (s[i].isLetterOrDigit() || s[i] == '_' || s[i] == '-')) i++
                    val word = s.substring(start, i)
                    val lower = word.lowercase()
                    val role = if (lower in YAML_LITERALS) Role.NUMBER else Role.PLAIN
                    out.add(Token(word, role))
                }
                else -> { out.add(Token(c.toString(), Role.PLAIN)); i++ }
            }
        }
        return out
    }

    private fun tokenizeMarkup(code: String): List<Token> {
        val out = mutableListOf<Token>()
        var i = 0
        while (i < code.length) {
            if (code[i] == '<') {
                if (code.startsWith("<!--", i)) {
                    val start = i; i += 4
                    while (i < code.length && !code.startsWith("-->", i)) i++
                    i = minOf(code.length, i + 3)
                    out.add(Token(code.substring(start, i), Role.COMMENT))
                    continue
                }
                if (code.startsWith("<!", i) || code.startsWith("<?", i)) {
                    val start = i
                    while (i < code.length && code[i] != '>') i++
                    if (i < code.length) i++
                    out.add(Token(code.substring(start, i), Role.META))
                    continue
                }
                out.add(Token("<", Role.META)); i++
                if (i < code.length && code[i] == '/') { out.add(Token("/", Role.META)); i++ }
                val nameStart = i
                while (i < code.length && (code[i].isLetterOrDigit() || code[i] in "-:_")) i++
                if (i > nameStart) out.add(Token(code.substring(nameStart, i), Role.TITLE))
                while (i < code.length && code[i] != '>') {
                    val c = code[i]
                    when {
                        c == '"' || c == '\'' -> {
                            val start = i; i = scanQuoted(code, i, c)
                            out.add(Token(code.substring(start, i), Role.STRING))
                        }
                        c == '/' && i + 1 < code.length && code[i + 1] == '>' -> {
                            out.add(Token("/>", Role.META)); i += 2; break
                        }
                        c.isLetter() || c == '_' || c == ':' -> {
                            val start = i
                            while (i < code.length && (code[i].isLetterOrDigit() || code[i] in "-:_")) i++
                            out.add(Token(code.substring(start, i), Role.TYPE))
                        }
                        else -> { out.add(Token(c.toString(), Role.PLAIN)); i++ }
                    }
                }
                if (i < code.length && code[i] == '>') { out.add(Token(">", Role.META)); i++ }
            } else {
                val start = i
                while (i < code.length && code[i] != '<') i++
                out.add(Token(code.substring(start, i), Role.PLAIN))
            }
        }
        return out
    }

    private fun tokenizeCss(code: String): List<Token> {
        val out = mutableListOf<Token>()
        var i = 0
        var inBlock = false
        while (i < code.length) {
            val c = code[i]
            when {
                c == '/' && i + 1 < code.length && code[i + 1] == '*' -> {
                    val start = i; i += 2
                    while (i + 1 < code.length && !(code[i] == '*' && code[i + 1] == '/')) i++
                    i = minOf(code.length, i + 2)
                    out.add(Token(code.substring(start, i), Role.COMMENT))
                }
                c == '"' || c == '\'' -> {
                    val start = i; i = scanQuoted(code, i, c)
                    out.add(Token(code.substring(start, i), Role.STRING))
                }
                c == '{' -> { inBlock = true; out.add(Token("{", Role.PLAIN)); i++ }
                c == '}' -> { inBlock = false; out.add(Token("}", Role.PLAIN)); i++ }
                c == '@' -> {
                    val start = i; i++
                    while (i < code.length && (code[i].isLetterOrDigit() || code[i] == '-')) i++
                    out.add(Token(code.substring(start, i), Role.KEYWORD))
                }
                c == '#' -> {
                    val start = i; i++
                    while (i < code.length && (code[i].isLetterOrDigit() || code[i] == '-' || code[i] == '_')) i++
                    out.add(Token(code.substring(start, i), if (inBlock) Role.NUMBER else Role.TITLE))
                }
                c == '.' && !inBlock && i + 1 < code.length && code[i + 1].isLetter() -> {
                    val start = i; i++
                    while (i < code.length && (code[i].isLetterOrDigit() || code[i] == '-' || code[i] == '_')) i++
                    out.add(Token(code.substring(start, i), Role.TITLE))
                }
                c == '!' -> {
                    val start = i; i++
                    while (i < code.length && code[i].isLetter()) i++
                    out.add(Token(code.substring(start, i), Role.META))
                }
                c.isDigit() -> {
                    val start = i; i = scanNumber(code, i)
                    while (i < code.length && (code[i].isLetter() || code[i] == '%')) i++
                    out.add(Token(code.substring(start, i), Role.NUMBER))
                }
                c.isLetter() || c == '-' -> {
                    val start = i
                    while (i < code.length && (code[i].isLetterOrDigit() || code[i] == '-' || code[i] == '_')) i++
                    val word = code.substring(start, i)
                    var j = i
                    while (j < code.length && (code[j] == ' ' || code[j] == '\t')) j++
                    val role = when {
                        inBlock && j < code.length && code[j] == ':' -> Role.TYPE
                        !inBlock -> Role.KEYWORD
                        else -> Role.PLAIN
                    }
                    out.add(Token(word, role))
                }
                else -> { out.add(Token(c.toString(), Role.PLAIN)); i++ }
            }
        }
        return out
    }

    private fun tokenizeMarkdown(code: String): List<Token> {
        val out = mutableListOf<Token>()
        val lines = code.split("\n")
        for ((idx, line) in lines.withIndex()) {
            val trimmed = line.trim()
            when {
                trimmed.startsWith("#") -> out.add(Token(line, Role.TITLE))
                trimmed.startsWith(">") -> out.add(Token(line, Role.COMMENT))
                trimmed.startsWith("```") -> out.add(Token(line, Role.META))
                else -> {
                    var i = 0
                    while (i < line.length) {
                        when (line[i]) {
                            '`' -> {
                                val start = i; i++
                                while (i < line.length && line[i] != '`') i++
                                if (i < line.length) i++
                                out.add(Token(line.substring(start, i), Role.STRING))
                            }
                            '[' -> {
                                val start = i
                                while (i < line.length && line[i] != ']') i++
                                if (i < line.length) i++
                                if (i < line.length && line[i] == '(') {
                                    while (i < line.length && line[i] != ')') i++
                                    if (i < line.length) i++
                                    out.add(Token(line.substring(start, i), Role.META))
                                } else {
                                    out.add(Token(line.substring(start, i), Role.PLAIN))
                                }
                            }
                            else -> { out.add(Token(line[i].toString(), Role.PLAIN)); i++ }
                        }
                    }
                }
            }
            if (idx + 1 < lines.size) out.add(Token("\n", Role.PLAIN))
        }
        return out
    }

    private val SQL_KEYWORDS = setOf(
        "select", "from", "where", "join", "inner", "left", "right", "outer", "full", "cross", "on",
        "insert", "into", "values", "update", "set", "delete", "create", "alter", "drop", "table",
        "index", "view", "trigger", "if", "not", "exists", "primary", "key", "foreign", "references",
        "unique", "default", "null", "is", "in", "like", "between", "and", "or", "as", "distinct",
        "order", "by", "asc", "desc", "group", "having", "limit", "offset", "union", "all", "case",
        "when", "then", "else", "end", "with", "returning", "begin", "commit", "rollback", "replace",
        "conflict", "do", "nothing", "true", "false", "count", "sum", "avg", "min", "max", "coalesce",
    )

    private fun tokenizeSql(code: String): List<Token> {
        val out = mutableListOf<Token>()
        var i = 0
        while (i < code.length) {
            val c = code[i]
            when {
                c == '-' && i + 1 < code.length && code[i + 1] == '-' -> {
                    val start = i
                    while (i < code.length && code[i] != '\n') i++
                    out.add(Token(code.substring(start, i), Role.COMMENT))
                }
                c == '/' && i + 1 < code.length && code[i + 1] == '*' -> {
                    val start = i; i += 2
                    while (i + 1 < code.length && !(code[i] == '*' && code[i + 1] == '/')) i++
                    i = minOf(code.length, i + 2)
                    out.add(Token(code.substring(start, i), Role.COMMENT))
                }
                c == '\'' || c == '"' -> {
                    val start = i; i = scanQuoted(code, i, c)
                    out.add(Token(code.substring(start, i), Role.STRING))
                }
                c.isDigit() -> {
                    val start = i; i = scanNumber(code, i)
                    out.add(Token(code.substring(start, i), Role.NUMBER))
                }
                c.isLetter() || c == '_' -> {
                    val start = i
                    while (i < code.length && (code[i].isLetterOrDigit() || code[i] == '_')) i++
                    val word = code.substring(start, i)
                    val lower = word.lowercase()
                    val role = when {
                        lower == "true" || lower == "false" || lower == "null" -> Role.NUMBER
                        lower in SQL_KEYWORDS -> Role.KEYWORD
                        else -> Role.PLAIN
                    }
                    out.add(Token(word, role))
                }
                else -> { out.add(Token(c.toString(), Role.PLAIN)); i++ }
            }
        }
        return out
    }

    private val HASH_COMMENT_LANGS = setOf("python", "ruby", "bash", "r", "graphql", "php")
    private val SLASH_COMMENT_LANGS = setOf("c", "cpp", "csharp", "go", "java", "javascript", "kotlin", "php", "rust", "swift", "typescript")
    private val FUNC_INTRODUCERS = setOf("func", "fn", "fun", "def", "function", "sub")
    private val TYPE_INTRODUCERS = setOf("class", "struct", "enum", "interface", "protocol", "trait", "type", "record", "object")

    private val CORE_KEYWORDS = setOf(
        "if", "else", "for", "while", "do", "break", "continue", "return", "switch", "case", "default",
        "try", "catch", "finally", "throw", "class", "import", "export", "new", "this", "super", "async", "await",
    )

    private val JS_KEYWORDS = CORE_KEYWORDS + setOf(
        "function", "const", "let", "var", "from", "as", "of", "in", "typeof", "instanceof", "void", "delete",
        "yield", "extends", "implements", "interface", "type", "enum", "namespace", "readonly", "public",
        "private", "protected", "static", "abstract", "override", "get", "set", "declare", "keyof", "infer",
    )
    private val SWIFT_KEYWORDS = CORE_KEYWORDS + setOf(
        "func", "let", "var", "struct", "enum", "protocol", "extension", "typealias", "guard", "defer",
        "where", "in", "is", "as", "throws", "rethrows", "public", "private", "fileprivate", "internal",
        "open", "static", "final", "override", "mutating", "nonmutating", "init", "deinit", "self", "Self",
        "get", "set", "some", "any", "actor", "nonisolated", "isolated", "inout", "fallthrough", "repeat",
    )
    private val KOTLIN_KEYWORDS = CORE_KEYWORDS + setOf(
        "fun", "val", "var", "object", "interface", "data", "sealed", "enum", "package", "when", "in", "is",
        "as", "override", "open", "abstract", "final", "public", "private", "protected", "internal",
        "companion", "suspend", "inline", "reified", "typealias", "init", "get", "set", "by", "where",
    )
    private val PYTHON_KEYWORDS = CORE_KEYWORDS + setOf(
        "def", "elif", "except", "raise", "from", "as", "in", "is", "not", "and", "or", "lambda", "yield",
        "with", "pass", "global", "nonlocal", "del", "assert", "match", "self",
    )
    private val RUST_KEYWORDS = CORE_KEYWORDS + setOf(
        "fn", "let", "mut", "struct", "enum", "trait", "impl", "mod", "use", "pub", "crate", "self", "Self",
        "match", "loop", "in", "as", "where", "type", "const", "static", "unsafe", "extern", "ref", "move",
        "dyn", "box",
    )
    private val GO_KEYWORDS = CORE_KEYWORDS + setOf(
        "func", "var", "const", "type", "struct", "interface", "package", "go", "chan", "select", "range",
        "defer", "fallthrough", "map", "goto",
    )
    private val JAVA_KEYWORDS = CORE_KEYWORDS + setOf(
        "interface", "enum", "extends", "implements", "package", "namespace", "using", "public", "private",
        "protected", "internal", "static", "final", "readonly", "abstract", "override", "virtual", "sealed",
        "struct", "record", "var", "const", "ref", "out", "params", "in", "is", "as", "sizeof", "typeof",
        "instanceof", "synchronized", "volatile", "throws", "yield", "lock", "foreach",
    )
    private val CPP_KEYWORDS = CORE_KEYWORDS + setOf(
        "struct", "enum", "union", "typedef", "namespace", "using", "template", "typename", "const",
        "constexpr", "static", "extern", "inline", "virtual", "override", "final", "public", "private",
        "protected", "explicit", "volatile", "sizeof", "delete", "goto", "auto", "nullptr",
    )
    private val RUBY_KEYWORDS = CORE_KEYWORDS + setOf(
        "def", "elsif", "end", "module", "begin", "rescue", "ensure", "until", "unless", "then", "yield",
        "self", "in", "and", "or", "not", "require", "include", "extend",
    )
    private val PHP_KEYWORDS = CORE_KEYWORDS + setOf(
        "function", "use", "namespace", "extends", "implements", "interface", "trait", "public", "private",
        "protected", "static", "final", "abstract", "const", "echo", "foreach", "as", "match", "require",
        "include", "yield", "readonly",
    )
    private val BASH_KEYWORDS = CORE_KEYWORDS + setOf(
        "then", "elif", "fi", "esac", "in", "done", "function", "local", "echo", "unset", "readonly", "until",
    )
    private val LUA_KEYWORDS = CORE_KEYWORDS + setOf(
        "function", "local", "end", "then", "elseif", "until", "repeat", "in", "and", "or", "not",
    )
    private val GRAPHQL_KEYWORDS = setOf(
        "query", "mutation", "subscription", "fragment", "on", "type", "interface", "union", "enum", "scalar", "input",
        "schema", "extend", "implements",
    )
    private val R_KEYWORDS = CORE_KEYWORDS + setOf("function", "in", "repeat", "next")
    private val DEFAULT_KEYWORDS = CORE_KEYWORDS + setOf(
        "function", "func", "def", "const", "let", "var", "struct", "enum", "interface", "type", "from", "in", "as", "self",
    )

    private fun keywordsFor(lang: String?): Set<String> = when (lang) {
        "javascript", "typescript" -> JS_KEYWORDS
        "swift" -> SWIFT_KEYWORDS
        "kotlin" -> KOTLIN_KEYWORDS
        "python" -> PYTHON_KEYWORDS
        "rust" -> RUST_KEYWORDS
        "go" -> GO_KEYWORDS
        "java", "csharp" -> JAVA_KEYWORDS
        "c", "cpp" -> CPP_KEYWORDS
        "ruby" -> RUBY_KEYWORDS
        "php" -> PHP_KEYWORDS
        "bash" -> BASH_KEYWORDS
        "lua" -> LUA_KEYWORDS
        "graphql" -> GRAPHQL_KEYWORDS
        "r" -> R_KEYWORDS
        else -> DEFAULT_KEYWORDS
    }

    private val LITERALS = setOf("true", "false", "nil", "null", "None", "True", "False", "undefined", "NaN", "Infinity")

    private val PRIMITIVE_TYPES = setOf(
        "void", "bool", "boolean", "byte", "char", "short", "int", "long", "float", "double", "string", "str",
        "number", "any", "never", "unknown", "object", "usize", "isize", "u8", "u16", "u32", "u64", "u128",
        "i8", "i16", "i32", "i64", "i128", "f32", "f64", "int8", "int16", "int32", "int64", "uint", "uint8",
        "uint16", "uint32", "uint64", "rune", "error", "size_t", "auto",
    )

    private fun tokenizeGeneral(code: String, lang: String?): List<Token> {
        val keywordSet = keywordsFor(lang)
        val allowSlash = lang == null || lang in SLASH_COMMENT_LANGS
        val allowHash = lang == null || lang in HASH_COMMENT_LANGS
        val isCPreproc = lang == "c" || lang == "cpp" || lang == "csharp"
        val isLua = lang == "lua"
        val out = mutableListOf<Token>()
        var i = 0
        var expectTitle = false
        var expectType = false

        while (i < code.length) {
            val c = code[i]
            if (allowSlash && c == '/' && i + 1 < code.length && code[i + 1] == '/') {
                val start = i
                while (i < code.length && code[i] != '\n') i++
                out.add(Token(code.substring(start, i), Role.COMMENT))
                continue
            }
            if (isLua && c == '-' && i + 1 < code.length && code[i + 1] == '-') {
                val start = i
                if (code.startsWith("--[[", i)) {
                    i += 4
                    while (i < code.length && !code.startsWith("]]", i)) i++
                    i = minOf(code.length, i + 2)
                } else {
                    while (i < code.length && code[i] != '\n') i++
                }
                out.add(Token(code.substring(start, i), Role.COMMENT))
                continue
            }
            if (allowHash && c == '#') {
                val start = i
                while (i < code.length && code[i] != '\n') i++
                out.add(Token(code.substring(start, i), Role.COMMENT))
                continue
            }
            if (allowSlash && c == '/' && i + 1 < code.length && code[i + 1] == '*') {
                val start = i; i += 2
                while (i + 1 < code.length && !(code[i] == '*' && code[i + 1] == '/')) i++
                i = minOf(code.length, i + 2)
                out.add(Token(code.substring(start, i), Role.COMMENT))
                continue
            }
            if (isCPreproc && c == '#') {
                val start = i; i++
                while (i < code.length && (code[i].isLetter() || code[i] == '_')) i++
                out.add(Token(code.substring(start, i), Role.META))
                continue
            }
            if (lang == "rust" && c == '#' && i + 1 < code.length && (code[i + 1] == '[' || code[i + 1] == '!')) {
                val start = i
                while (i < code.length && code[i] != ']' && code[i] != '\n') i++
                if (i < code.length && code[i] == ']') i++
                out.add(Token(code.substring(start, i), Role.META))
                continue
            }
            if (c == '@' && i + 1 < code.length && (code[i + 1].isLetter() || code[i + 1] == '_')) {
                val start = i; i++
                while (i < code.length && (code[i].isLetterOrDigit() || code[i] == '_')) i++
                out.add(Token(code.substring(start, i), Role.META))
                continue
            }
            if ((c == '"' || c == '\'') && i + 2 < code.length && code[i + 1] == c && code[i + 2] == c) {
                val start = i; i += 3
                while (i + 2 < code.length && !(code[i] == c && code[i + 1] == c && code[i + 2] == c)) {
                    i += if (code[i] == '\\') 2 else 1
                }
                i = minOf(code.length, i + 3)
                out.add(Token(code.substring(start, i), Role.STRING))
                expectTitle = false; expectType = false
                continue
            }
            if (c == '"' || c == '`' || (c == '\'' && !(lang == "rust" && isRustLifetime(code, i)))) {
                val start = i; i = scanQuoted(code, i, c)
                out.add(Token(code.substring(start, i), Role.STRING))
                expectTitle = false; expectType = false
                continue
            }
            if (c.isDigit() && (i == 0 || !(code[i - 1].isLetter() || code[i - 1] == '_'))) {
                val start = i; i = scanNumber(code, i)
                out.add(Token(code.substring(start, i), Role.NUMBER))
                expectTitle = false; expectType = false
                continue
            }
            if (c.isLetter() || c == '_' || (lang == "php" && c == '$')) {
                val start = i
                if (c == '$') i++
                while (i < code.length && (code[i].isLetterOrDigit() || code[i] == '_')) i++
                val word = code.substring(start, i)
                val role = when {
                    expectTitle -> { expectTitle = false; Role.TITLE }
                    expectType -> { expectType = false; Role.TYPE }
                    word in LITERALS -> Role.NUMBER
                    word in keywordSet -> {
                        expectTitle = word in FUNC_INTRODUCERS
                        expectType = word in TYPE_INTRODUCERS
                        Role.KEYWORD
                    }
                    word in PRIMITIVE_TYPES -> Role.TYPE
                    isPascalType(word) -> Role.TYPE
                    else -> Role.PLAIN
                }
                out.add(Token(word, role))
                continue
            }
            if (c != ' ' && c != '\t') { expectTitle = false; expectType = false }
            out.add(Token(c.toString(), Role.PLAIN))
            i++
        }
        return out
    }

    private fun isPascalType(word: String) = word.length >= 2 && word[0].isUpperCase() && word.drop(1).any { it.isLowerCase() }

    private fun isRustLifetime(code: String, i: Int): Boolean {
        if (i + 1 >= code.length || !(code[i + 1].isLetter() || code[i + 1] == '_')) return false
        var j = i + 2
        while (j < code.length && (code[j].isLetterOrDigit() || code[j] == '_')) j++
        return j >= code.length || code[j] != '\''
    }

    private fun scanQuoted(code: String, start: Int, quote: Char): Int {
        var i = start + 1
        while (i < code.length) {
            val c = code[i]
            when {
                c == '\\' && i + 1 < code.length -> i += 2
                c == quote -> return i + 1
                c == '\n' && quote != '`' -> return i
                else -> i++
            }
        }
        return i
    }

    private fun scanNumber(code: String, start: Int): Int {
        var i = start
        if (i + 1 < code.length && code[i] == '0' && code[i + 1] in "xXbBoO") {
            i += 2
            while (i < code.length && (code[i].isDigit() || code[i] in 'a'..'f' || code[i] in 'A'..'F' || code[i] == '_')) i++
            return i
        }
        while (i < code.length && (code[i].isDigit() || code[i] == '_')) i++
        if (i + 1 < code.length && code[i] == '.' && code[i + 1].isDigit()) {
            i++
            while (i < code.length && (code[i].isDigit() || code[i] == '_')) i++
        }
        if (i < code.length && (code[i] == 'e' || code[i] == 'E')) {
            var j = i + 1
            if (j < code.length && (code[j] == '+' || code[j] == '-')) j++
            if (j < code.length && code[j].isDigit()) {
                i = j
                while (i < code.length && (code[i].isDigit() || code[i] == '_')) i++
            }
        }
        return i
    }
}
