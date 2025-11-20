const fs = require("node:fs");
const path = require("node:path");
const { svelte2tsx } = require("svelte2tsx");

const normalize = p => p.replace(/\\/g, "/");

const FALLBACK_STUB = `
  type Props = Record<string, any>;
  declare const component: () => any;
  export default component;
`;

function svelte2props(code) {
  const patterns = [
    "export type $$Props =",
    "type $$Props =",
    "export type $$ComponentProps =",
    "type $$ComponentProps =",
  ];

  let type_start = -1;
  let prefix = "";

  for (const p of patterns) {
    type_start = code.indexOf(p);
    if (type_start !== -1) {
      prefix = p;
      break;
    }
  }

  if (type_start === -1) return FALLBACK_STUB;

  const after_equals = type_start + prefix.length;
  let brace_count = 0;
  let end_position = code.length;

  for (let i = after_equals; i < code.length; i++) {
    const char = code[i];
    if (char === "{") {
      brace_count++;
    } else if (char === "}") {
      if (brace_count > 0) brace_count--;
    } else if (char === ";" && brace_count === 0) {
      end_position = i;
      break;
    }
  }

  const props = code.substring(after_equals, end_position).trim();

  if (
    !props ||
    props.includes("$$Props") ||
    props.includes("$$ComponentProps") ||
    props.includes("export default") ||
    props.includes("__sveltets_")
  ) return FALLBACK_STUB;

  return `
    type Props = ${props};
    declare const component: (props: Props) => any;
    export default component;
  `;
}

function init(mods) {
  const ts = mods.typescript;

  function create(info) {
    const host = info.languageServiceHost;
    const project = info.project;

    const compiler_options =
      (project && project.getCompilerOptions?.()) ||
      host.getCompilationSettings?.() || {};

    const project_directory = project && project.getCurrentDirectory?.() ||
      process.cwd();

    const base_url = compiler_options.baseUrl
      ? path.resolve(project_directory, compiler_options.baseUrl)
      : project_directory;

    const paths = compiler_options.paths || {};

    // #view/Index or #view/Index.svelte -> real path
    function alias2svelte(spec) {
      const path_keys = Object.keys(paths);
      if (!path_keys.length) return undefined;

      for (const pattern of path_keys) {
        const targets = paths[pattern];
        if (!Array.isArray(targets) || !targets.length) continue;

        const star_index = pattern.indexOf("*");
        let matched = "";

        if (star_index === -1) {
          // no wildcard in pattern
          if (pattern !== spec) continue;
        } else {
          const prefix = pattern.slice(0, star_index);
          const suffix = pattern.slice(star_index + 1);

          if (!spec.startsWith(prefix) || !spec.endsWith(suffix)) continue;
          matched = spec.slice(prefix.length, spec.length - suffix.length);
        }

        for (const target of targets) {
          const target_star_index = target.indexOf("*");
          let base_relative;

          if (target_star_index === -1) {
            // no wildcard, take as is
            base_relative = target;
          } else {
            const target_prefix = target.slice(0, target_star_index);
            const target_suffix = target.slice(target_star_index + 1);
            base_relative = target_prefix + matched + target_suffix;
          }

          const extension = path.extname(base_relative);
          let candidate_relative;

          if (extension === ".svelte") {
            // already a .svelte path (e.g. "views/*.svelte" case)
            candidate_relative = base_relative;
          } else if (extension === "") {
            // no extension ("views/*" case) -> append ".svelte"
            candidate_relative = base_relative + ".svelte";
          } else {
            // .ts/.js/etc -> not a svelte target
            continue;
          }

          const candidate = path.resolve(base_url, candidate_relative);
          if (ts.sys.fileExists(candidate)) return normalize(candidate);
        }
      }

      return undefined;
    }

    // ../views/Index or ../views/Index.svelte -> real path
    function relative2svelte(spec, containing_file) {
      const base = normalize(path.resolve(path.dirname(containing_file), spec));

      if (base.endsWith(".svelte")) {
        return ts.sys.fileExists(base) ? base : undefined;
      }

      const candidate = `${base}.svelte`;
      return ts.sys.fileExists(candidate) ? candidate : undefined;
    }

    const resolve_literals = host.resolveModuleNameLiterals
      ? host.resolveModuleNameLiterals.bind(host)
      : undefined;

    if (resolve_literals) {
      host.resolveModuleNameLiterals = (
        module_literals,
        containing_file,
        ...rest
      ) => {
        const base = resolve_literals(
          module_literals,
          containing_file,
          ...rest
        );

        return base.map((res, i) => {
          const spec = module_literals[i]?.text;
          if (!spec) return res;

          let svelte_path;

          if (spec.endsWith(".svelte")) {
            if (spec.startsWith(".") || spec.startsWith("/")) {
              svelte_path = relative2svelte(spec, containing_file);
            } else {
              svelte_path = alias2svelte(spec);
            }
          } else {
            const last_slash = spec.lastIndexOf("/");
            const last_segment =
              last_slash === -1 ? spec : spec.slice(last_slash + 1);
            const has_dot = last_segment.includes(".");

            // if it already has an extension (.ts, .js, .tsx, ...), don't touch
            if (!has_dot) {
              if (spec.startsWith(".") || spec.startsWith("/")) {
                svelte_path = relative2svelte(spec, containing_file);
              } else {
                svelte_path = alias2svelte(spec);
              }
            }
          }

          if (!svelte_path) {
            return res;
          }

          return {
            resolvedModule: {
              ...(res && res.resolvedModule ? res.resolvedModule : {}),
              resolvedFileName: svelte_path,
              extension: ts.Extension.Ts,
              isExternalLibraryImport:
                res &&
                  res.resolvedModule &&
                  typeof res.resolvedModule.isExternalLibraryImport === "boolean"
                  ? res.resolvedModule.isExternalLibraryImport
                  : false,
            },
          };
        });
      };
    }

    const get_script_snapshot = host.getScriptSnapshot
      ? host.getScriptSnapshot.bind(host)
      : undefined;

    host.getScriptSnapshot = filename => {
      if (normalize(filename).endsWith(".svelte")) {
        let svelte_source = "";
        if (get_script_snapshot) {
          const source = get_script_snapshot(filename);
          if (source) svelte_source = source.getText(0, source.getLength());
        }
        if (!svelte_source) {
          const raw = ts.sys.readFile(filename);
          if (raw !== null) svelte_source = raw;
        }

        if (!svelte_source) return ts.ScriptSnapshot.fromString(FALLBACK_STUB);

        try {
          const { code } = svelte2tsx(svelte_source, {
            filename: path.basename(filename),
            isTsFile: true,
          });

          return ts.ScriptSnapshot.fromString(svelte2props(code));
        } catch (error) {
          return ts.ScriptSnapshot.fromString(FALLBACK_STUB);
        }
      }

      if (get_script_snapshot) return get_script_snapshot(filename);

      const text = ts.sys.readFile(filename);
      if (text === undefined) return undefined;

      return ts.ScriptSnapshot.fromString(text);
    };

    return info.languageService;
  }

  return { create };
}

module.exports = init;
