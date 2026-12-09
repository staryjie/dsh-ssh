# 完整性标签自检脚本

检查工作区内的文件是否带 Windows 低完整性（Low Mandatory Level）标签。

## 为什么需要它

DSH 的 Agent 以低完整性进程运行。工作区根目录带 Low 标签，因此在其下新建的文件
会继承 Low。但是 **从外部（如 Git checkout、提权脚本）覆盖写出的文件可能丢失该标签**，
变成默认的中等完整性（Medium）。低完整性进程无法删除或覆盖 Medium 文件，表现为：

```
git checkout <commit> -- lib/tools.js
error: unable to unlink old 'lib/tools.js': Invalid argument
```

这与文件的 DACL 授权无关——Windows 的完整性检查发生在 DACL 之前。

## 用法

在本仓库根目录执行（普通权限即可，脚本只读）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\check-integrity.ps1
```

默认检查 `index.js`、`client.js`、`lib/*.js`、`cordis.patch.yml` 以及 `.js/.json/.yml/.md`
源文件。参数 `-Path` 可指定其他目录，`-All` 可检查所有文件。

输出中：
- `LOW` —— 正常，低完整性进程可读写。
- `无标签` —— 异常，该文件是当前写操作（checkout / 覆盖）会失败的对象。

## 发现无标签文件怎么办

参见 README「已知限制」一节中「新建文件缺 Low 完整性标签」条目。简要步骤：

1. 先确认工作区干净（HEAD 有完整版本），提权删除这些文件；
2. 用普通权限 `git checkout HEAD -- <路径>` 重建，新文件会从 Low 标签的目录继承 Low；
3. 重新运行本脚本，确认全部为 LOW。

> 注意：设置完整性标签需要 WRITE_DAC 权限，低完整性进程做不到，所以修复必须走
> 「删除 + 重建」而不是直接 `icacls /setintegritylevel`。
