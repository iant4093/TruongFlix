sub initHome()
    m.homeView = m.top.findNode("homeView")
    m.hero = m.top.findNode("hero")
    m.heroImage = m.top.findNode("heroImage")
    m.shelfViews = [m.top.findNode("shelfOne"), m.top.findNode("shelfTwo")]
    m.shelfNames = [m.top.findNode("shelfName1"), m.top.findNode("shelfName2")]
    m.cells = [[],[]]
    for r = 0 to 1
        for c = 0 to 6
            cell = m.shelfViews[r].createChild("ShelfCard")
            cell.visible = false
            m.cells[r].push(cell)
        end for
    end for
    shade = m.top.findNode("shade")
    x = 0
    for each alpha in ["ff","fa","f5","ef","e7","dc","ce","bf","ad","99","85","71","5d","4a","38","29","1b","10","08","03"]
        strip = shade.createChild("Rectangle")
        strip.translation = [x,0]
        strip.width = 16
        strip.height = 216
        strip.color = "0x202020" + alpha
        x += 16
    end for
    clearHome()
end sub

sub clearHome()
    m.homeView.visible = false
    m.heroImage.uri = ""
    m.top.findNode("panorama").uri = ""
    m.titleStack = []
    m.homeRow = -1
    m.homeCol = {}
    m.heroButton = 0
    m.quickPlay = false
    m.homeRows = []
    m.titleMap = {}
    m.heroItem = invalid
    m.baseRows = []
    m.shelfSection = invalid
    for each shelf in m.cells
        for each card in shelf
            card.entry = {uri:"",title:"",meta:"",progress:0,portrait:true}
            card.visible = false
        end for
    end for
end sub

function picture(uri as dynamic) as string
    if getInterface(uri,"ifString") = invalid or uri = "" then return ""
    if left(uri,1) = "/" then return m.host + uri
    if left(uri,8) = "https://" or left(uri,7) = "http://" then return uri
    return ""
end function

sub setLibrary(data as object)
    m.library = data
    m.titleStack = []
    m.titleMap = {}
    for each entry in data.all
        m.titleMap[entry.key] = entry
    end for
    if data.clips <> invalid
        for each clip in data.clips
            m.titleMap[clip.key] = clip
        end for
    end if
    m.baseRows = data.rows
    ' A selected shelf uses the All titles grid. Keep its source section
    ' when progress or library changes replace the underlying title map.
    configureSection(true)
end sub

function sectionName() as string
    if m.activeTab = 1 then return "movies"
    if m.activeTab = 2 then return "tv"
    return "home"
end function

function inLibrarySection(item as dynamic, section as string) as boolean
    if item = invalid then return false
    if section = "movies" then return item.kind = "movie"
    if section = "tv" then return item.kind = "tv" or item.episodeRef <> invalid
    return true
end function

sub configureSection(refresh = false as boolean)
    data = m.library
    name = sectionName()
    if m.activeTab = 3 and m.shelf <> "" and m.shelfSection <> invalid then name = m.shelfSection
    if m.shelfSection = name and not refresh then return
    if m.shelfSection <> invalid and m.shelfSection <> name
        m.homeRow = -1
        m.homeCol = {}
        m.heroButton = 0
    end if
    m.shelfSection = name
    m.useShelves = name = "home"
    m.sectionOrder = invalid
    m.homeRows = []
    m.heroItem = data.featured
    strips = m.baseRows
    if data.sections <> invalid and data.sections[name] <> invalid
        selected = data.sections[name]
        m.useShelves = selected.mode <> "All titles"
        m.sectionOrder = selected.keys
        if selected.rows <> invalid then strips = selected.rows
        m.heroItem = invalid
        if selected.featured <> invalid then m.heroItem = m.titleMap[selected.featured]
    end if
    if not inLibrarySection(m.heroItem,name) then m.heroItem = invalid
    ' Older hosts only send combined Home rows. Scope the visible copy and
    ' leave the original available when the viewer returns to Home.
    for each shelf in strips
        items = []
        if shelf.keys <> invalid
            for each id in shelf.keys
                if inLibrarySection(m.titleMap[id],name) then items.push(m.titleMap[id])
            end for
        else if shelf.items <> invalid
            for each item in shelf.items
                if inLibrarySection(item,name) then items.push(item)
            end for
        end if
        if items.count() > 0 then m.homeRows.push({id:shelf.id,title:shelf.title,items:items})
    end for
    if m.homeRows.count() = 0 and data.all.count() > 0
        m.homeRows.push({title:"All titles",items:baseTitles()})
        if m.homeRows[0].items.count() = 0 then m.homeRows = []
    end if
    m.library.rows = m.homeRows
    m.portrait = data.portrait = true
    if m.heroItem = invalid and m.homeRow < 0 then m.homeRow = 0
    if m.homeRow >= m.homeRows.count() then m.homeRow = 0
    m.heroImage.uri = ""
    if m.heroItem <> invalid
        item = m.heroItem
        m.heroImage.uri = picture(item.backdrop)
        m.heroImage.translation = [478,0]
        m.heroImage.width = 662
        if m.heroImage.uri = ""
            m.heroImage.translation = [844,0]
            m.heroImage.width = 148
            m.heroImage.uri = picture(item.poster)
        end if
        m.top.findNode("heroKind").text = "FEATURED"
        m.top.findNode("heroName").text = item.title
        m.top.findNode("heroMeta").text = caption(item)
        if item.progress <> invalid and item.progress > 0 then m.top.findNode("playText").text = "Resume" else m.top.findNode("playText").text = "Play"
    end if
end sub

function shelfColumn(row as integer) as integer
    if row < 0 then return 0
    index = m.homeCol[row.toStr()]
    if index = invalid or index >= m.homeRows[row].items.count() then return 0
    return index
end function

sub paintShelf(slot as integer, index as integer)
    view = m.shelfViews[slot]
    view.visible = index >= 0 and index < m.homeRows.count()
    if not view.visible then return
    row = m.homeRows[index]
    m.shelfNames[slot].text = row.title
    portrait = m.portrait and row.id <> "continue"
    column = shelfColumn(index)
    size = 5
    stride = 231
    if portrait
        size = 7
        stride = 165
    end if
    start = int(column/size)*size
    for i = 0 to 6
        card = m.cells[slot][i]
        card.visible = i < size and start+i < row.items.count()
        if card.visible
            item = row.items[start+i]
            card.translation = [i*stride,39]
            uri = artwork(item)
            if not portrait and picture(item.backdrop) <> "" then uri = picture(item.backdrop)
            ratio = item.progress
            if ratio = invalid or ratio < 0 or ratio > 1 then ratio = 0
            meta = kindOfTitle(item)
            if item.year <> invalid then meta += "   ·   " + item.year.toStr()
            if item.hint <> invalid and item.hint <> "" then meta = item.hint
            card.entry = {title:item.title, meta:meta, uri:uri, progress:ratio, portrait:portrait}
            card.selected = not m.inTabs and index = m.homeRow and start+i = column
        end if
    end for
end sub

sub paintHome()
    if not m.homeView.visible then return
    m.hero.visible = m.heroItem <> invalid and m.homeRow <= 0
    if m.hero.visible
        for each button in ["play","info"]
            chosen = not m.inTabs and m.homeRow = -1 and ((button = "play" and m.heroButton = 0) or (button = "info" and m.heroButton = 1))
            fill = m.top.findNode(button+"Fill")
            label = m.top.findNode(button+"Text")
            if chosen
                fill.color = "0xffffffff"
                label.color = "0x141414ff"
            else
                fill.color = "0x454545ff"
                label.color = "0xffffffff"
            end if
        end for
        m.shelfViews[0].visible = false
        paintShelf(1,0)
    else
        topRow = m.homeRow - 1
        if topRow < 0 then topRow = 0
        paintShelf(0, topRow)
        paintShelf(1, topRow+1)
    end if
    if m.inTabs
        m.status.text = "OK to select    ·    Down for home    ·    Back for profiles"
    else if m.homeRow < 0
        m.status.text = "Down for shelves    ·    * Library options"
    else if m.homeRows.count() > 0
        row = m.homeRows[m.homeRow]
        col = shelfColumn(m.homeRow)
        item = row.items[col]
        m.status.text = (col+1).toStr() + " / " + row.items.count().toStr() + "      " + item.title + "    ·    " + caption(item)
    end if
end sub

function homeKey(key as string) as boolean
    if key = "up"
        if m.homeRow <= 0 and (m.homeRow < 0 or m.heroItem = invalid)
            focusTabs(true)
            return true
        end if
        m.homeRow -= 1
    else if key = "down"
        if m.homeRow + 1 < m.homeRows.count() then m.homeRow += 1
    else if key = "left" or key = "right" or key = "fastforward" or key = "rewind"
        if m.homeRow < 0
            if key = "left" then m.heroButton = 0 else m.heroButton = 1
        else
            col = shelfColumn(m.homeRow)
            if key = "left" then col -= 1
            if key = "right" then col += 1
            if key = "rewind" then col -= 5
            if key = "fastforward" then col += 5
            if col < 0 then col = 0
            total = m.homeRows[m.homeRow].items.count()
            if col >= total then col = total-1
            m.homeCol[m.homeRow.toStr()] = col
        end if
    else if key = "OK" or key = "play"
        item = m.heroItem
        if m.homeRow >= 0 then item = m.homeRows[m.homeRow].items[shelfColumn(m.homeRow)]
        if item <> invalid
            if item.episodeRef <> invalid
                playItem({type:"episode",id:item.episodeRef,label:item.title})
            else
                m.quickPlay = key = "play" or (m.homeRow < 0 and m.heroButton = 0)
                request("title",invalid,m.query+"&item="+item.key)
            end if
        end if
        return true
    else
        return false
    end if
    paintHome()
    return true
end function
