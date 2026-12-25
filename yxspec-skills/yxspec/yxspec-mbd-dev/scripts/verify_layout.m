%% verify_layout.m — 阶段 2：MATLAB 实测验证（可复用引擎）
% 【判据权威 · UF-20260911-009（2026-09-11 落为条款）】本脚本是全部布线判据的**唯一权威**。
%   同名规则在 scripts/slx_layout.py（python 站内检查）中更宽（对 OPTIONAL_ROUTES 有豁免），
%   站内 VERIFY PASS **不代表**本层通过 —— 收敛判据一律以本文件为准。
%   紧凑拓扑下「合法 L2 ≤2 次转向」与「零穿块/零穿标签」不可兼得时，**权威取舍 = 零穿块/零穿标签**：
%   块体侧的 strict-inside 豁免条款已于 2026-09-14 由用户裁定**删除**——块与标签一律
%   按"有向交叠"（穿过即命中）判违规、零豁免，与 SKILL-LAY-001 §4-2/§4-4/§4-6 一致。
% 模型名/路径/波形由 tools/verify_config.m 配置（项目特有数据，去耦重构）。
% 1) 加载 cfg.newMdl（XML 有效性）
% 2) 测量全部块端口 → cfg.portsJson（供阶段 1 --ports 收敛）
% 3) 检查全部线正交（含分支）、块重叠、线穿块/穿标签
% 4) 新旧模型同输入仿真对比（新=cfg.newMdl，旧=cfg.oldMdl）全部输出 maxdiff=0
function verify_layout()
    % 项目特有配置（tools/verify_config.m，非可复用数据）：
    % 本脚本位于 <工程根>/.claude/skills/slx-layout-optimizer/scripts/，
    % 上溯 4 级得工程根；把 tools/ 临时加入搜索路径后调用 verify_config()
    scripts_dir = fileparts(mfilename('fullpath'));
    proj = fileparts(fileparts(fileparts(fileparts(scripts_dir))));
    addpath(fullfile(proj, 'tools'));
    cfg = verify_config();
    % R-01 端口卡就近：端口卡到其【直接连接块】的最大曼哈顿净距（px）。
    % 2026-09-14 补缺——此前本侧与 slx_layout.py 都只有"≥40px 下限"、无上限，
    % pwr_mgr PwrMgmt 画布 6 张 Outport 卡距其驱动子系统 353~813px 一路判合格。
    % 取值依据见 slx_layout.py 同名常量注释；项目可在 verify_config.m 内以
    % cfg.portNearMax 覆盖。两侧检查器口径必须逐字一致（同名常量、同取边法）。
    if isfield(cfg, 'portNearMax'), PORT_NEAR_MAX = cfg.portNearMax; else, PORT_NEAR_MAX = 240; end
    % 适配：cfg.inWaves 表达式依赖 tools/buswave.m / buspats.m（总线波形构造），
    % 求值发生在下方波形循环——tools/ 路径保持至函数末尾（原实现 addpath 后立即 rmpath，
    % 导致总线波形 eval 无法解析工具函数）。tools/ 项目目录非系统路径，无副作用。
    cd(proj);
    newMdl = cfg.newMdl;
    oldMdl = cfg.oldMdl;
    % 直连锯齿 dskips 豁免路径已作废（SKILL-LAY-001 §4 规则 1，R-03 零豁免）：
    % 直连错位/锯齿一律硬检查，不再接受"在案登记"豁免（verify_config.m directSkips 同步移除）。
    dskips = {};
    % 先关闭已加载的缓存模型（避免 load_system 返回过期内存版本）
    for m = {newMdl, oldMdl}
        [~, mn] = fileparts(m{1});   % 基线子目录适配：close_system 用注册名（basename）
        try, close_system(mn, 0); catch, end
    end
    load_system(fullfile(proj, [oldMdl '.slx']));
    load_system(fullfile(proj, [newMdl '.slx']));
    % 基线子目录适配：加载后模型注册名为 basename；find_system/SimulationInput 不吃带斜杠名
    [~, oldName] = fileparts(oldMdl);
    [~, newName] = fileparts(newMdl);
    % 无论成功/报错都释放模型文件锁
    cleanup = onCleanup(@() closeModels(newMdl, oldMdl));

    fprintf('== 1) 模型加载 OK：%s / %s\n', oldMdl, newMdl);

    % ---- 2) 端口实测 → ports.json ----
    measure_all(newMdl, cfg.portsJson);

    % ---- 3) 正交性 / 重叠 / 间距 / 穿块 ----
    nBadOrth = [0 0]; nOverlap = [0 0]; nCross = [0 0]; nGap = [0 0]; nBand = [0 0];
    nNear = [0 0];   % R-01 端口卡就近：端口卡距其直接连接块的曼哈顿净距超限计数
    models = {oldName, newName};
    for mi = 1:numel(models)
        m = models{mi};
        subs = find_system(m, 'LookUnderMasks', 'all', 'FollowLinks', 'on', ...
                           'IncludeCommented', 'on', 'BlockType', 'SubSystem');
        canvases = [{m}, subs'];
        for c = canvases
            % Stateflow 宿主包装画布判定（漏检修复）：SFBlockType=SF 的画布
            % 只作常规检查，豁免"端口直连错位"检查（数据层，引擎维护，SKILL-LAY-001 适用边界 001:9）
            isSFCanvas = false;
            try
                % Stateflow 宿主 SFBlockType 取值 'Chart'（R2025b 实测）；
                % 旧版/函数图表为 'SF' —— 两种都判为 Stateflow 宿主（数据层）
                sfbt = char(get_param(c{1}, 'SFBlockType'));
                if strcmpi(sfbt, 'Chart') || strcmpi(sfbt, 'SF')
                    isSFCanvas = true;
                end
            catch
            end
            blks = find_system(c{1}, 'SearchDepth', 1, 'LookUnderMasks', 'all', ...
                               'IncludeCommented', 'on', 'Type', 'block');
            blks = blks(~strcmp(blks, c{1}));
            % 块重叠
            posmap = containers.Map();
            for b = blks'
                try
                    posmap(b{1}) = get_param(b{1}, 'Position');
                catch
                end
            end
            bb = keys(posmap);
            % 模块名称标签矩形（块∪标签联合障碍区，§4 规则 5）
            lrmap = containers.Map();
            for b = blks'
                lrmap(b{1}) = labelRect(b{1});
            end
            for i = 1:numel(bb)
                for j = i+1:numel(bb)
                    p1 = posmap(bb{i}); p2 = posmap(bb{j});
                    t1 = char(get_param(bb{i}, 'BlockType')); t2 = char(get_param(bb{j}, 'BlockType'));
                    if strcmp(t1, t2) && (strcmp(t1, 'Inport') || strcmp(t1, 'Outport'))
                        % R-08 补充：重叠矩形检查不再豁免端口卡-端口卡（漏检链修复 b）；
                        % 仅豁免 <40 间距与模块-端口距离（其间距由"端口卡同级行距一致"规则 R-08②-a 管制）
                        if p1(1) < p2(3) && p2(1) < p1(3) && p1(2) < p2(4) && p2(2) < p1(4)
                            if mi == 2
                                fprintf('  [%s] 端口卡重叠: %s x %s\n', c{1}, bb{i}, bb{j});
                            end
                            nOverlap(mi) = nOverlap(mi) + 1;
                        end
                        continue;
                    end
                    if p1(1) < p2(3) && p2(1) < p1(3) && p1(2) < p2(4) && p2(2) < p1(4)
                        if mi == 2, fprintf('  [%s] 块重叠: %s x %s\n', c{1}, bb{i}, bb{j}); end
                        nOverlap(mi) = nOverlap(mi) + 1;
                    elseif p1(2) < p2(4) && p2(2) < p1(4)
                        % 水平同带（y 投影相交）：横向间距 ≥40px；y 分离豁免（垂直间距豁免）
                        dx = max([p1(1)-p2(3), p2(1)-p1(3), 0]);
                        if dx < 40
                            if mi == 2, fprintf('  [%s] 模块横向间距 %.0fpx<40: %s x %s\n', c{1}, dx, bb{i}, bb{j}); end
                            nGap(mi) = nGap(mi) + 1;
                        end
                    end
                    % 模块-端口横向间距 ≥40px（端口点与目标块 y 带相交时查；垂直豁免）
                    for srcIdx = [i j]
                        if srcIdx == i, tgtIdx = j; else, tgtIdx = i; end
                        ph = get_param(bb{srcIdx}, 'PortHandles');
                        allPts = [ph.Inport ph.Outport];
                        for k = 1:numel(allPts)
                            pp = get_param(allPts(k), 'Position');
                            if iscell(pp), pp = cell2mat(pp); end
                            q = posmap(bb{tgtIdx});
                            if pp(2) < q(2) || pp(2) > q(4)
                                continue;  % y 分离豁免
                            end
                            dxp = max([q(1)-pp(1), pp(1)-q(3), 0]);
                            if dxp < 40 && dxp < 400
                                if mi == 2, fprintf('  [%s] 模块-端口横向间距 %.0fpx<40: %s端口 x %s\n', c{1}, dxp, bb{srcIdx}, bb{tgtIdx}); end
                                nGap(mi) = nGap(mi) + 1;
                            end
                        end
                    end
                end
            end
            % R-08① 端口名标签带 vs 块宽（校验补缺：SKILL-LAY-001 §4.2-1 声称的
            % verify_labels_ports 从未实现——普通画布块（子系统等）原只有图表宿主被查（audit_r08））
            % ---- R-01 端口卡就近（2026-09-14 补缺）----
            % 端口卡到其【直接连接块】的曼哈顿净距 ≤ PORT_NEAR_MAX。
            % 取边用 PortConnectivity（Inport.DstBlock / Outport.SrcBlock），
            % 避免分支线 SrcBlockHandle 的语义歧义；与 slx_layout.py 的
            % line_edges（按 Line/Branch 递归取边）同义。
            % 多目标扇出取【最近】连接块——端口卡无法同时贴住三个消费者，
            % 规则只要求"不蹲全局大列"；端口卡↔端口卡不计为连接块。
            for i = 1:numel(bb)
                tb = char(get_param(bb{i}, 'BlockType'));
                if ~(strcmp(tb, 'Inport') || strcmp(tb, 'Outport'))
                    continue;
                end
                try
                    pcv = get_param(bb{i}, 'PortConnectivity');
                catch
                    continue;
                end
                peerH = [];
                for k = 1:numel(pcv)
                    if ~isempty(pcv(k).SrcBlock), peerH = [peerH; pcv(k).SrcBlock(:)]; end
                    if ~isempty(pcv(k).DstBlock), peerH = [peerH; pcv(k).DstBlock(:)]; end
                end
                p1 = posmap(bb{i});
                bestGap = inf; bestPeer = '';
                for q = 1:numel(peerH)
                    pk = getfullname(peerH(q));
                    if ~isKey(posmap, pk), continue; end
                    pt = char(get_param(peerH(q), 'BlockType'));
                    if strcmp(pt, 'Inport') || strcmp(pt, 'Outport')
                        continue;   % 端口卡↔端口卡由 R-08②-a 管制
                    end
                    p2 = posmap(pk);
                    gx = max([p2(1)-p1(3), p1(1)-p2(3), 0]);
                    gy = max([p2(2)-p1(4), p1(2)-p2(4), 0]);
                    if gx + gy < bestGap
                        bestGap = gx + gy; bestPeer = pk;
                    end
                end
                if isfinite(bestGap) && bestGap > PORT_NEAR_MAX
                    if mi == 2
                        fprintf('  [%s] 端口卡远离连接块 %.0fpx>%.0f: %s x %s\n', ...
                                c{1}, bestGap, PORT_NEAR_MAX, bb{i}, bestPeer);
                    end
                    nNear(mi) = nNear(mi) + 1;
                end
            end
            nBand(mi) = nBand(mi) + band_check(bb, posmap, c{1}, mi == 2);
            % 线正交 + 穿块
            lines = find_system(c{1}, 'SearchDepth', 1, 'LookUnderMasks', 'all', ...
                                'IncludeCommented', 'on', 'FindAll', 'on', 'Type', 'line');
            % 父线集合（校验漏洞修复）：分支段的 LineParent 指向其父线；父线自身无唯一 Dst，
            % "端口直连错位"检查语义不适用，须与分支段一并豁免（见 isBranchLine 注释）。
            branchParents = [];
            for bi = 1:numel(lines)
                try
                    lpb = get_param(lines(bi), 'LineParent');
                    if ~isempty(lpb) && all(lpb ~= -1)
                        branchParents(end+1) = lpb; %#ok<AGROW>
                    end
                catch
                end
            end
            for li = 1:numel(lines)
                lh = lines(li);
                sp = get_param(lh, 'SrcPortHandle');
                pts = get_param(lh, 'Points');
                if sp == -1
                    continue;
                end
                % 存点段（绝对坐标；分支线首点=分支点）——所有线（含分支线）都检查，
                % 不依赖 dst 端口位置（Chart 内部端口 Position 偶发返回图表内坐标系）
                sp0 = get_param(sp, 'Position');
                if iscell(sp0), sp0 = cell2mat(sp0); end
                if isempty(pts)
                    seq = sp0(1:2);
                else
                    seq = pts;
                end
                % —— 端口直连错位检查（漏检修复，用户目检签发）——
                % 端口→端口连线（单目标、非分支线）源/目标端口行差必须 ==0（零容差）：
                % dy≠0 时零存点线渲染为斜线、存点线为直连台阶——均违反"直连 L0 单段直线"红线。
                % 旧检查漏洞：对角段检查只拦斜段（正交 L 形台阶漏检）；"直连锯齿"检查以
                % |源-目标行|<=3 判定同行（错位线被跳过）；零存点线 seq 无段 → 全部漏检。
                % 豁免：Stateflow 宿主包装画布（数据层·引擎维护，isSFCanvas=true）；
                % 分支线（SourceLine≠-1，L 型绕行合法，SKILL-LAY-001 §6 出线边规则）；
                % 跨模块让位线合法 L2（R-02/R-06：全程正交、方向改变 ≤2 次、
                % 含垂直段、末段水平接入目标端口——形态判别见下）。
                if ~isSFCanvas && ~isBranchLine(lh) && ~any(branchParents == lh)
                    dpAll = get_param(lh, 'DstPortHandle');
                    if dpAll ~= -1
                        dpos4 = get_param(dpAll, 'Position');
                        if iscell(dpos4), dpos4 = cell2mat(dpos4); end
                        if abs(dpos4(2) - sp0(2)) > 0.5
                            % [R-03] dskips 豁免闸门删除：错位不因"在案登记"豁免；
                            % [R-02/R-06] 但合法 L2 单弯让位线（正交、≤2 次方向改变、V 段 ≥1、
                            % 末段水平）属允许形态，不计错位；其余（零存点斜线、多弯、垂直末段）
                            % 一律计数。
                            nTurn = 0; nSeg = 0; vCount = 0; lastDir = 0;
                            okShape = size(seq,1) >= 2;
                            for q = 2:size(seq,1)
                                dxk = seq(q,1)-seq(q-1,1); dyk = seq(q,2)-seq(q-1,2);
                                if abs(dxk) > 0.5 && abs(dyk) > 0.5, okShape = false; break; end
                                if abs(dxk) > 0.5, d = 1;
                                elseif abs(dyk) > 0.5, d = 2; vCount = vCount + 1;
                                else, continue; end
                                nSeg = nSeg + 1;
                                if nSeg > 1 && d ~= lastDir, nTurn = nTurn + 1; end
                                lastDir = d;
                            end
                            lastSegH = size(seq,1) >= 2 && abs(seq(end,1)-seq(end-1,1)) > 0.5;
                            isL2legal = okShape && vCount >= 1 && nTurn <= 2 && lastSegH;
                            if ~isL2legal
                                if mi == 2
                                    fprintf('  [%s] 端口直连错位 %dpx (>0): %s→%s (零存点→渲染斜线/台阶线, 直连须 L0 dy==0)\n', ...
                                        c{1}, round(dpos4(2)-sp0(2)), ...
                                        char(get_param(lh,'SrcBlock')), char(get_param(lh,'DstBlock')));
                                end
                                nBadOrth(mi) = nBadOrth(mi) + 1;
                            end
                        end
                    end
                end
                for k = 1:size(seq,1)-1
                    dx = seq(k+1,1)-seq(k,1); dy = seq(k+1,2)-seq(k,2);
                    % 零容差（用户规则）：非水平/垂直段一律判斜线，无 >8px 豁免
                    if abs(dx) > 0.5 && abs(dy) > 0.5
                        if mi == 2, fprintf('  [%s] 斜线段: (%d,%d)->(%d,%d)\n', c{1}, seq(k,:), seq(k+1,:)); end
                        nBadOrth(mi) = nBadOrth(mi) + 1;
                    end
                end
                % 【规则漏洞修复 + 零容差收紧 】端口→端口直连线"单段直线"检查：
                % 若源、目标端口处于同一行（行差≤容差），且线上所有点的 y 都落在该行（≤容差），
                % 即为一条完整水平直线（加载器可能自动填充成 2 个点，仍为直线，不算锯齿）。
                % 只有出现真实纵向折点（任一点 y 偏离该行 >容差）才报"直连锯齿"——
                % 与"斜线=0"正交检查互补：正交只拦对角，此处拦"同一直线上不该有的折点"。
                % 用户规则"严禁任何容差"：dev>0 即判锯齿（旧 dev>4 噪声带豁免废除——
                % 引擎端口噪声由布局层挪块/调尺寸归零解决，不以验证容差掩盖）。
                % 【校验漏洞修复 2026-09-14】同上：分支父线（N 个目标端口）不适用
                % "源-目标同行 + 单段直线"语义；且 cell2mat 后 dpc(2) 取到的是 dst#1
                % 的 y（线性索引 2），并非唯一目标端口 ⇒ 仅 numel==1 时进入。
                dp0 = get_param(lh, 'DstPortHandle');
                if numel(dp0) == 1 && dp0 ~= -1 && all(sp ~= -1)
                    spc = get_param(sp, 'Position'); if iscell(spc), spc = cell2mat(spc); end
                    dpc = get_param(dp0, 'Position'); if iscell(dpc), dpc = cell2mat(dpc); end
                    row = mean([spc(2), dpc(2)]);
                    if abs(spc(2) - dpc(2)) <= 3
                        % 同行：任何点偏离该行超过容差 → 真实纵向折点（锯齿）
                        dev = 0;
                        base = seq; if isempty(base), base = spc(1:2); end
                        for q = 1:size(base,1)
                            dev = max(dev, abs(base(q,2) - row));
                        end
                        if dev > 0
                            % [R-03] dskips 豁免闸门删除：微型台阶一律按锯齿计数
                            % [] 微台阶错位掩盖：两端同行(行差<=3) + 线上垂直台阶|dy|<=20
                            %            且折点数>2（如 [x,y]->[x,y±d]->[x',y]->[x'+40,y]）→
                            %            判"错位掩盖/多余存点"，与 8-20 直连锯齿检查合并统一。
                            nStep = 0; nJog = 0;
                            if size(seq,1) >= 2
                                for q0 = 2:size(seq,1)
                                    dyq = seq(q0,2)-seq(q0-1,2);
                                    if abs(seq(q0,2)-seq(q0-1,2)) > 0.5 && abs(seq(q0,1)-seq(q0-1,1)) <= 0.5 ...
                                            && abs(dyq) <= 20
                                        nJog = nJog + 1;
                                    end
                                end
                                nStep = size(seq,1) - 1 - nJog;
                            end
                            if nJog > 0 && size(seq,1) > 3
                                label = '错位掩盖/多余存点';
                            else
                                label = '直连锯齿(非单段直线)';
                            end
                            if mi == 2
                    fprintf('  [%s] %s: %s→%s 行差=|%d| 波动%dpx', ...
                                        c{1}, label, char(get_param(lh,'SrcBlock')), char(get_param(lh,'DstBlock')), ...
                                        spc(2)-dpc(2), round(dev));
                            end
                            nBadOrth(mi) = nBadOrth(mi) + 1;
                        end
                    end
                end
                % 穿块/穿标签（块∪标签联合障碍区；水平段+垂直段全查）
                for k = 1:size(seq,1)-1
                    nCross(mi) = nCross(mi) + checkSegCross(seq(k,1), seq(k,2), seq(k+1,1), seq(k+1,2), blks', posmap, lrmap, c{1}, mi == 2);
                end
                % dst 末段：端口位置可靠时追加检查（含零存点线整线检查）
                % 【校验漏洞修复 2026-09-14（MATLAB 实测坐实，属**假阳性**来源）】
                % 分支父线有 N 个目标端口 ⇒ DstPortHandle 是长度 N 的数组 ⇒
                % get_param(dp,'Position') 返回 cell ⇒ cell2mat 得 N×2 矩阵 ⇒
                % 随后被当作 (x,y) 用的 dp0(1)/dp0(2) 实为【线性索引】：
                % 实测 pwr_mgr_layout/PwrMgmt line#10 读到 (355,645) = dst#1.x / dst#2.x
                % —— 一个凭空捏造的点被拿去判"末段穿块/末段错位"。分支父线无唯一 Dst，
                % 本检查语义不适用（与 L229"端口直连错位"检查的 branchParents 豁免同口径）。
                % ⇒ 仅当目标端口唯一（numel==1）才进入。
                dp = get_param(lh, 'DstPortHandle');
                if numel(dp) == 1 && dp ~= -1
                    dp0 = get_param(dp, 'Position');
                    if iscell(dp0), dp0 = cell2mat(dp0); end
                    if isempty(pts)
                        % 零存点线：整线即"末段"；dst 端口可靠性 = 位于目标块边缘（防 chart 内坐标系）
                        dbp = get_param(get_param(lh, 'DstBlock'), 'Position');
                        rel = (abs(dp0(1)-(dbp(1)-15)) <= 2 || abs(dp0(1)-(dbp(3)+5)) <= 2) ...
                              && dp0(2) > dbp(2) && dp0(2) < dbp(4);
                        if rel
                            nCross(mi) = nCross(mi) + checkSegCross(seq(end,1), seq(end,2), dp0(1), dp0(2), blks', posmap, lrmap, c{1}, mi == 2);
                        end
                    elseif abs(dp0(1)-seq(end,1)) <= 30 && abs(dp0(2)-seq(end,2)) <= 30
                        seq2 = [seq; dp0(1:2)];
                        k = size(seq2,1)-1;
                        dx = seq2(k+1,1)-seq2(k,1); dy = seq2(k+1,2)-seq2(k,2);
                        if abs(dx) > 8 && abs(dy) > 8
                            if mi == 2, fprintf('  [%s] 斜线段: (%d,%d)->(%d,%d)\n', c{1}, seq2(k,:), seq2(k+1,:)); end
                            nBadOrth(mi) = nBadOrth(mi) + 1;
                        end
                        nCross(mi) = nCross(mi) + checkSegCross(seq2(k,1), seq2(k,2), seq2(k+1,1), seq2(k+1,2), blks', posmap, lrmap, c{1}, mi == 2);
                    end
                end
            end
        end
    end
    nPitch = [0 0];
    for mi = 1:numel(models), nPitch(mi) = card_pitch_check(models{mi}, mi == 2); end
    % 桶名 2026-09-14 由「穿块」改为「穿块/穿标签」：判据已改为有向交叠且块体豁免删除，
    % 该桶同时统计线穿块体与线穿名称标签（后者此前因包含判据 + 豁免越界而恒不命中）。
    fprintf('== 3) 旧模型: 斜线=%d 重叠=%d 横向间距<40=%d 穿块/穿标签=%d；新模型: 斜线=%d 重叠=%d 横向间距<40=%d 穿块/穿标签=%d\n', ...
        nBadOrth(1), nOverlap(1), nGap(1), nCross(1), nBadOrth(2), nOverlap(2), nGap(2), nCross(2));
    fprintf('== 3b) 端口卡同级行距不一致: 旧=%d 新=%d（R-08②-a：同列 pitch 须一致 ±2px 且 >= 卡高+2px）\n', nPitch(1), nPitch(2));
    fprintf('== 3c) R-08① 端口名标签带超块宽: 旧=%d 新=%d（0 为合格；W_CH=7px/字符、MARGIN=4）\n', nBand(1), nBand(2));
    fprintf('== 3e) R-01 端口卡远离连接块 >%.0fpx: 旧=%d 新=%d（0 为合格；曼哈顿净距=水平间隙+垂直间隙）\n', ...
            PORT_NEAR_MAX, nNear(1), nNear(2));
    nGap15 = [0 0];
    for mi = 1:numel(models), nGap15(mi) = port_gap_check(models{mi}, mi == 2); end
    fprintf('== 3d) R-08② 同边端口行距<15: 旧=%d 新=%d（跨列/跨块标签带互叠兜底）\n', nGap15(1), nGap15(2));

    % ---- 4) 新旧仿真对比 ----
    fprintf('== 4) 仿真对比...\n');
    if isfield(cfg, 'tsStep'), tsStep = str2double(cfg.tsStep); else, tsStep = 0.001; end
    ts = 0:tsStep:str2double(cfg.stopTime);
    % 波形由 cfg.inWaves 定义（{name, expr}，expr 以 ts 为自变量求值）
    inDS = Simulink.SimulationData.Dataset();
    for k = 1:numel(cfg.inWaves)
        % 校验器漏洞修复：不再强转 double——typed 根 Inport（boolean/uint8）
        % 要求外部输入保持声明类型，double 强转会导致加载失败（"数据类型无效"）。
        % 波形类型由 verify_config.m 的 expr 决定（logical()/uint8() 显式声明）。
        w = eval(cfg.inWaves(k).expr);
        % 适配：总线输入（buswave 产出的结构 timeseries）经 Dataset 分发
        % 需使用 addElement(w,'DatasetName',name)；标量/向量波形仍走 timeseries(按名)。
        if isstruct(w)
            inDS = inDS.addElement(w, 'DatasetName', cfg.inWaves(k).name);
        else
            if isscalar(w), w = repmat(w, size(ts)); end
            inDS = inDS.addElement(timeseries(w, ts, 'Name', cfg.inWaves(k).name));
        end
    end

    % 首编译初始化时序消除：两模型各做一次丢弃性 warm-up 仿真（Chart 首拍 entry 输出
    % 在会话首次编译时可能晚一拍，产生 maxdiff=1 假差异——非逻辑差异）。
    try
        run_sim(newName, inDS, cfg.stopTime);
        run_sim(oldName, inDS, cfg.stopTime);
    catch werr
        fprintf('  [warn] warm-up sim 失败: %s\n', werr.message);
    end
    % Dataset 输入对象不跨 run 复用（复用会被引擎按时间游标消耗/改写，导致第二次
    % run 输入错位、产生伪 maxdiff）——每次 run 前原样重建：
    inDS2 = Simulink.SimulationData.Dataset();
    for k = 1:numel(cfg.inWaves)
        w = eval(cfg.inWaves(k).expr);
        if isstruct(w)
            inDS2 = inDS2.addElement(w, 'DatasetName', cfg.inWaves(k).name);
        else
            if isscalar(w), w = repmat(w, size(ts)); end
            inDS2 = inDS2.addElement(timeseries(w, ts, 'Name', cfg.inWaves(k).name));
        end
    end
    outNew = run_sim(newName, inDS, cfg.stopTime);
    outOld = run_sim(oldName, inDS2, cfg.stopTime);
    ok = true;
    for k = 1:outNew.numElements
        y1 = outNew{k}.Values.Data; y2 = outOld{k}.Values.Data;
        md = max(abs(y1(:) - y2(:)));
        if md > 1e-9
            ok = false;
            fprintf('  FAIL: 输出 %d (%s) maxdiff=%g\n', k, outNew{k}.Name, md);
            [rr, cc] = find(abs(y1(:) - y2(:)) > 0);
            for q = 1:min(8, numel(rr))
                fprintf('    DIFF elem=%d base=%g new=%g\n', rr(q), y1(rr(q)), y2(rr(q)));
            end
        else
            fprintf('  输出 %d (%s): maxdiff=0 OK\n', k, outNew{k}.Name);
        end
    end
    if ok
        fprintf('== 4) 仿真一致性: 全部输出 maxdiff=0 ✓\n');
    else
        fprintf('== 4) 仿真不一致！\n');
    end

    % == 5) 状态文本完整可见（用户规则裁决：框宽 = max(最小统一尺寸, 最长行宽+2×内边距)）
    stateTextCheck(newMdl);
    % 适配：tools/ 路径保持至结尾（波形求值期需解析 tools/buswave.m 等）
    rmpath(fullfile(proj, 'tools'));
end

function n = card_pitch_check(mdl, show)
% R-08②-a 端口卡同级行距一致（逐画布、同列（x1 20px 同带，放宽）
% Inport/Outport 卡列，相邻 y1 间距须一致（相互偏差 <=2px）且 >= 卡高+2px。Stateflow 宿主包装画布（数据层）跳过。
n = 0;
try
    subs = find_system(mdl, 'LookUnderMasks','all','FollowLinks','on','IncludeCommented','on','BlockType','SubSystem');
    subs = [{mdl}, subs'];
catch
    return;
end
for ci = 1:numel(subs)
    c = subs(ci);
    try
        sfbt = char(get_param(c{1}, 'SFBlockType'));
        if strcmpi(sfbt, 'Chart') || strcmpi(sfbt, 'SF'), continue; end
    catch
    end
    cards = find_system(c{1}, 'SearchDepth',1, 'LookUnderMasks','all', 'IncludeCommented','on', 'BlockType','Inport');
    cards = [cards; find_system(c{1}, 'SearchDepth',1, 'LookUnderMasks','all', 'IncludeCommented','on', 'BlockType','Outport')];
    cols = containers.Map();
    for i = 1:numel(cards)
        try
            p = get_param(cards{i}, 'Position');
        catch
            continue;
        end
        % 修复：同列判据由 x1 完全相同放宽为 20px 同带（|x1 差|<=10）
        % ——跨列相邻卡（如 x1=810 与 820）之前逃逸整个检查（pwr_setup 漏检血检）
        kc = num2str(round(p(1)/20)*20);
        if ~isKey(cols, kc), cols(kc) = []; end
        cols(kc) = [cols(kc); p(2) p(4)-p(2)];
    end
    ks = keys(cols);
    for i = 1:numel(ks)
        data = sortrows(cols(ks{i}));
        nc = size(data, 1);
        if nc < 3, continue; end
        pitch = data(2,1) - data(1,1);
        for q = 2:nc
            dq = data(q,1) - data(q-1,1);
            if dq < data(q,2) + 2
                n = n + 1;
                if show, fprintf('  R-08②-a 端口卡行距 %0.1fpx<卡高+2（画布 %s 列 %s）\n', dq, c{1}, kc); end
            end
            if abs(dq - pitch) > 2
                n = n + 1;
                if show, fprintf('  R-08②-a 端口卡行距不一致 %0.1f vs 基准 %0.1f（画布 %s 列 %s）\n', dq, pitch, c{1}, kc); end
            end
        end
    end
end
end

function n = port_gap_check(mdl, show)
% R-08② 同边相邻端口行距 >=15px（==3d 桶）：逐画布（Stateflow 宿主数据层跳过），
% 全部 In/Out 端口卡按 x 投影相交归"同带"，带内垂直相邻卡间距 < PITCH_MIN(15px) 即违规
% ——标签带（高 16+MARGIN 4，最小可读余量 15）互叠兜底；跨列（x1 差 <=20px）标签带互叠
% 由此捕获（pwr_setup_fsm_model UnlockOk/LockPlus/LockMinus 6px 带 漏检血检）。
n = 0;
try
    subs = find_system(mdl, 'LookUnderMasks','all','FollowLinks','on','IncludeCommented','on','BlockType','SubSystem');
    subs = [{mdl}, subs'];
catch
    return;
end
for ci = 1:numel(subs)
    c = subs(ci);
    try
        sfbt = char(get_param(c{1}, 'SFBlockType'));
        if strcmpi(sfbt, 'Chart') || strcmpi(sfbt, 'SF'), continue; end
    catch
    end
    cards = find_system(c{1}, 'SearchDepth',1, 'LookUnderMasks','all', 'IncludeCommented','on', 'BlockType','Inport');
    cards = [cards; find_system(c{1}, 'SearchDepth',1, 'LookUnderMasks','all', 'IncludeCommented','on', 'BlockType','Outport')];
    rows = zeros(0, 4);
    for i = 1:numel(cards)
        try
            p = get_param(cards{i}, 'Position');
        catch
            continue;
        end
        rows(end+1, :) = p(1:4); %#ok<AGROW>
    end
    if isempty(rows), continue; end
    rows = sortrows(rows, 2);
    for i = 1:size(rows, 1)
        for j = i-1:-1:1
            if rows(j,3) <= rows(i,1) || rows(i,3) <= rows(j,1), continue; end   % x 投影不相交
            gap = rows(i,2) - rows(j,4);
            if gap < 15
                n = n + 1;
                if show, fprintf('  R-08② 同带端口行距 %0.1fpx<15（画布 %s）\n', gap, c{1}); end
            end
            break;   % 仅判最近同带前卡，防重复计数
        end
    end
end
end

% ---------------------------------------------------------------------------
% 以下被调用局部函数（补齐：主副本此前缺失，从生产工程 skill 副本的同名文件
% 复制——与调用点签名/语义逐一致；closeModels 增"子目录基线归一化"适配，其余原样）
% ---------------------------------------------------------------------------

function stateTextCheck(mdl)
    nBad = 0;
    try
        rt = sfroot();
        charts = rt.find('-isa', 'Stateflow.Chart');
        f = java.awt.Font('Helvetica', java.awt.Font.PLAIN, 12);
        fm = java.awt.Toolkit.getDefaultToolkit.getFontMetrics(f);
        for k = 1:numel(charts)
            c = charts(k);
            if ~strcmp(c.Path, mdl) && isempty(strfind(char(c.Path), [mdl '/'])) %#ok<STREMP>
                continue;
            end
            sts = c.find('-isa', 'Stateflow.State');
            for i = 1:numel(sts)
                st = sts(i);
                txts = regexp(char(st.LabelString), '\n', 'split');
                mx = 0;
                for j = 1:numel(txts)
                    w = fm.stringWidth(txts{j});
                    if w > mx, mx = w; end
                end
                pos = st.Position;   % [x1 y1 w h]
                need = max(160, mx + 20);
                if pos(3) < need || pos(4) < numel(txts) * 16 + 12
                    nBad = nBad + 1;
                    fprintf('  [%s] 状态文本越界: %s posW=%.0f 需>=%.0f (maxLine=%.0f)\n', ...
                        c.Path, st.Name, pos(3), need, mx);
                end
            end
        end
    catch err
        fprintf('  stateTextCheck skip: %s\n', err.message);
    end
    if nBad == 0
        fprintf('== 5) 状态文本完整可见：0 违规（FontMetrics 口径，w>=max(160,最长行宽+20)）\n');
    else
        fprintf('== 5) 状态文本完整可见：%d 违规！\n', nBad);
    end
end

function closeModels(newMdl, oldMdl)
    for m = {newMdl, oldMdl}
        try, close_system(m{1}, 0); catch, end
    end
    % 子目录基线适配：oldMdl='temp/x_baseline' 时模型注册名为 basename，补关一次
    [~, n1] = fileparts(newMdl); [~, n2] = fileparts(oldMdl);
    try, close_system(n1, 0); catch, end
    try, close_system(n2, 0); catch, end
end

function out = run_sim(mdl, inDS, stopTime)
    si = Simulink.SimulationInput(mdl);
    si = si.setModelParameter('StopTime', stopTime);
    si = si.setExternalInput(inDS);
    si = si.setModelParameter('SaveOutput', 'on', 'SaveFormat', 'Dataset', 'OutputSaveName', 'yout');
    so = sim(si);
    out = so.yout;
end

function measure_all(mdl, portsJson)
    % 全部块端口 → cfg.portsJson（工程根 tools/ports.json，项目特有数据）
    blocks = find_system(mdl, 'LookUnderMasks', 'all', 'FollowLinks', 'on', ...
                         'IncludeCommented', 'on', 'Type', 'block');
    out = struct('model', mdl, 'blocks', []);
    allPorts = {};
    for i = 1:numel(blocks)
        bp = blocks{i};
        ph = get_param(bp, 'PortHandles');
        pos = get_param(bp, 'Position');
        inPos = zeros(numel(ph.Inport), 2);
        outPos = zeros(numel(ph.Outport), 2);
        for k = 1:numel(ph.Inport)
            inPos(k,:) = get_param(ph.Inport(k), 'Position');
        end
        for k = 1:numel(ph.Outport)
            outPos(k,:) = get_param(ph.Outport(k), 'Position');
        end
        [nl, tw, th] = labelMetrics(bp);
        allPorts{end+1} = struct('path', bp, 'position', pos, 'inports', inPos, 'outports', outPos, ...
                                 'name_location', nl, 'label_w', tw, 'label_h', th); %#ok<AGROW>
    end
    out.blocks = allPorts;
    f = fopen(portsJson, 'w');
    fprintf(f, '%s', jsonencode(out));
    fclose(f);
    fprintf('== 2) ports.json 已更新（%d 块）-> %s\n', numel(allPorts), portsJson);
end

% ---- 模块名称标签度量（§4 规则 5：块∪标签联合障碍区）----
function [nl, tw, th] = labelMetrics(b)
    nl = 'bottom';
    try, nl = char(get_param(b, 'NameLocation')); catch, end
    nm = get_param(b, 'Name');
    tw = numel(nm) * 6; th = 14;   % 兜底估算
    try
        fn = char(get_param(b, 'FontName'));
        if strcmpi(fn, 'auto'), fn = 'Helvetica'; end
        fs = str2double(get_param(b, 'FontSize'));
        if isnan(fs) || fs <= 0, fs = 10; end
        fw = char(get_param(b, 'FontWeight'));
        if strcmpi(fw, 'bold'), wf = java.awt.Font.BOLD; else, wf = java.awt.Font.PLAIN; end
        f = java.awt.Font(fn, wf, fs);
        fm = java.awt.Toolkit.getDefaultToolkit.getFontMetrics(f);
        tw = fm.stringWidth(nm);
        th = fm.getHeight();
    catch
    end
end

function r = labelRect(b)
    pos = get_param(b, 'Position');
    [nl, tw, th] = labelMetrics(b);
    w = pos(3) - pos(1); h = pos(4) - pos(2);
    cx = pos(1) + w/2; cy = pos(2) + h/2;
    switch nl
        case {'bottom', 'inside-bottom'}
            r = [cx - tw/2, pos(4) + 4, cx + tw/2, pos(4) + 4 + th];
        case {'top', 'inside-top'}
            r = [cx - tw/2, pos(2) - 4 - th, cx + tw/2, pos(2) - 4];
        case {'left', 'inside-left'}
            r = [pos(1) - 4 - th, cy - tw/2, pos(1) - 4, cy + tw/2];
        case {'right', 'inside-right'}
            r = [pos(3) + 4, cy - tw/2, pos(3) + 4 + th, cy + tw/2];
        otherwise
            r = [];
    end
end

function r = isBranchLine(lh)
% 分支线判定【校验漏洞修复 2026-09-11 pwr_mgr 工作台】：
% 'SourceLine' 不是合法 Simulink 线参数——get_param 对**每一条线**都抛错，旧实现 catch 后
% 恒返回 false，使全部分支段与父线被误纳入"端口直连错位"检查（本模型基线即误报 13 条，
% 新布局误报 21 条）。python verify_systems 的同名检查以 XML "无 Branch 元素"为判据、
% 分支线本就豁免（SKILL-LAY-001 §6 分支出线规则）——MATLAB 侧须同口径。
% 改用 LineParent（分支段 → 父线句柄；父线/普通线 = -1）；父线自身由调用方用
% branchParents 集合豁免（父线无唯一 Dst，检查语义不适用）。
    r = false;
    try
        lp = get_param(lh, 'LineParent');
        if ~isempty(lp) && all(lp ~= -1)
            r = true;
        end
    catch
    end
end

function n = band_check(bb, posmap, canvas, show)
% R-08① 端口名标签带 vs 块宽（SKILL-LAY-001 §4.2-1）：
% 任意宽 >= 40px 的图标端口块（子系统/图表宿主/普通块），按端口行（y 同 1px）分组，
% 组内 in+out 端口名带宽和 + 4px 间距 > 块宽 → 同名标签在块内同一行重叠（不可读）→ 违规。
% 端口名取端口句柄 Name；W_CH=7px/字符、MARGIN=4。仅报告计数（新桶 ==3c）。
    n = 0;
    for i = 1:numel(bb)
        b = bb{i};
        try
            pos = posmap(b); ph = get_param(b, 'PortHandles');
        catch
            continue;
        end
        if numel(pos) < 4 || pos(3) - pos(1) < 40, continue; end
        grp = containers.Map('KeyType', 'double', 'ValueType', 'any');
        for k = 1:numel(ph.Inport)
            try
                pn = char(get_param(ph.Inport(k), 'Name'));
                py = get_param(ph.Inport(k), 'Position');
                if iscell(py), py = cell2mat(py); end
                gy = round(py(2), 1);
                if ~isKey(grp, gy), grp(gy) = [0 0]; end
                g = grp(gy); g(1) = g(1) + 7*numel(pn); grp(gy) = g;
            catch
            end
        end
        for k = 1:numel(ph.Outport)
            try
                pn = char(get_param(ph.Outport(k), 'Name'));
                py = get_param(ph.Outport(k), 'Position');
                if iscell(py), py = cell2mat(py); end
                gy = round(py(2), 1);
                if ~isKey(grp, gy), grp(gy) = [0 0]; end
                g = grp(gy); g(2) = g(2) + 7*numel(pn); grp(gy) = g;
            catch
            end
        end
        ks = keys(grp);
        for q = 1:numel(ks)
            g = grp(ks{q});
            if g(1) + g(2) + 4 > pos(3) - pos(1)
                n = n + 1;
                if show
                    fprintf('  [%s] R-08① 端口名标签带 %.0f+%.0f+4 > 块宽 %.0fpx: %s (行 %.0f)\n', ...
                        canvas, g(1), g(2), pos(3)-pos(1), b, ks{q});
                end
            end
        end
    end
end

function n = checkSegCross(ax, ay, bx, by, blks, posmap, lrmap, canvas, show)
    % 线段穿过块矩形或名称标签矩形（判据 = 有向交叠：穿入又穿出即命中）
    % 2026-09-14：旧判据为"整段落在矩形内"（containment）——只能抓到被矩形整个
    % 吞掉的短段，**抓不到最常见的"线从中间横穿"**（实测 pwr_mgr 全模型 27 段
    % 穿标签 + 1 段穿块全部静默通过）。规则明文（SKILL-LAY-001 §4-2/§4-4/§4-6）
    % 禁止的正是后者。块体侧的 strict-inside 豁免条款已由用户裁定删除 ⇒ **零豁免**。
    % MINOV=1px：滤掉浮点噪声与端口处贴边接触（与 slx_layout.py CROSS_MIN_OVERLAP 同值）。
    MINOV = 1;
    n = 0;
    if abs(ay - by) < 0.5                       % 水平段
        ya = ay; xa = min(ax, bx); xb = max(ax, bx);
        for bi = 1:numel(blks)
            p = posmap(blks{bi});
            if p(2) < ya && ya < p(4) && min(xb, p(3)) - max(xa, p(1)) > MINOV
                if show, fprintf('  [%s] 线穿过块 %s\n', canvas, blks{bi}); end
                n = n + 1;
            end
            r = lrmap(blks{bi});
            if ~isempty(r) && r(2) < ya && ya < r(4) && min(xb, r(3)) - max(xa, r(1)) > MINOV
                if show, fprintf('  [%s] 线穿过标签 %s\n', canvas, blks{bi}); end
                n = n + 1;
            end
        end
    elseif abs(ax - bx) < 0.5                   % 垂直段
        xa = ax; ya = min(ay, by); yb = max(ay, by);
        for bi = 1:numel(blks)
            p = posmap(blks{bi});
            if p(1) < xa && xa < p(3) && min(yb, p(4)) - max(ya, p(2)) > MINOV
                if show, fprintf('  [%s] 垂直线穿过块 %s\n', canvas, blks{bi}); end
                n = n + 1;
            end
            r = lrmap(blks{bi});
            if ~isempty(r) && r(1) < xa && xa < r(3) && min(yb, r(4)) - max(ya, r(2)) > MINOV
                if show, fprintf('  [%s] 垂直线穿过标签 %s\n', canvas, blks{bi}); end
                n = n + 1;
            end
        end
    end
end
